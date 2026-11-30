import { getSystemErrorMessage } from "node:util";
import { CString, dlopen, JSCallback, ptr, type Pointer } from "bun:ffi";

const SYSTEMD = Buffer.from("org.freedesktop.systemd1\0");
const MANAGER_PATH = Buffer.from("/org/freedesktop/systemd1\0");
const MANAGER = Buffer.from("org.freedesktop.systemd1.Manager\0");
const ACCESS_DENIED = Buffer.from("org.freedesktop.DBus.Error.AccessDenied\0");
const AUTHENTICATION_REQUIRED = Buffer.from(
  "org.freedesktop.DBus.Error.InteractiveAuthorizationRequired\0",
);
const STRING_TYPE = "s".charCodeAt(0);
const OBJECT_PATH_TYPE = "o".charCodeAt(0);
const HANDLER = { args: ["ptr", "ptr", "ptr"], returns: "i32" } as const;
const WAIT_FOREVER = 0xffff_ffff_ffff_ffffn;

type RestartReply =
  | { kind: "queued"; job: string }
  | { kind: "denied" }
  | { kind: "failed"; reason: string };

export function restartSystemdUnit(unit: string): "done" | "denied" {
  const lib = dlopen("libsystemd.so.0", {
    sd_bus_open_system: { args: ["ptr"], returns: "i32" },
    sd_bus_close: { args: ["ptr"], returns: "void" },
    sd_bus_unref: { args: ["ptr"], returns: "ptr" },
    sd_bus_match_signal: { args: ["ptr", "ptr", "ptr", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    sd_bus_message_new_method_call: { args: ["ptr", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    sd_bus_message_set_allow_interactive_authorization: { args: ["ptr", "i32"], returns: "i32" },
    sd_bus_message_append_basic: { args: ["ptr", "i8", "ptr"], returns: "i32" },
    sd_bus_message_read_basic: { args: ["ptr", "i8", "ptr"], returns: "i32" },
    sd_bus_message_skip: { args: ["ptr", "ptr"], returns: "i32" },
    sd_bus_message_unref: { args: ["ptr"], returns: "ptr" },
    sd_bus_message_get_sender: { args: ["ptr"], returns: "ptr" },
    sd_bus_message_is_method_error: { args: ["ptr", "ptr"], returns: "i32" },
    sd_bus_call_async: { args: ["ptr", "ptr", "ptr", "ptr", "ptr", "u64"], returns: "i32" },
    sd_bus_process: { args: ["ptr", "ptr"], returns: "i32" },
    sd_bus_wait: { args: ["ptr", "u64"], returns: "i32" },
  });
  const sd = lib.symbols;
  const bus = new BigUint64Array(1);
  const request = new BigUint64Array(1);
  const value = new BigUint64Array(1);
  let onReply: JSCallback | undefined;
  let onJobRemoved: JSCallback | undefined;

  function failure(reason: string): Error {
    return new Error(`Failed to restart ${unit}: ${reason}`);
  }

  function check(result: number, operation: string): number {
    if (result < 0) throw failure(`${operation}: ${getSystemErrorMessage(result)}`);
    return result;
  }

  function readString(message: Pointer, type = STRING_TYPE): string | undefined {
    return sd.sd_bus_message_read_basic(message, type, ptr(value)) > 0
      ? new CString(value[0]!)
      : undefined;
  }

  function senderOf(message: Pointer): string {
    return new CString(sd.sd_bus_message_get_sender(message));
  }

  try {
    check(sd.sd_bus_open_system(ptr(bus)), "connect to the system bus");
    const connection = bus[0]!;
    const state: { reply?: RestartReply; jobs: Map<string, string> } = { jobs: new Map() };
    const skipId = Buffer.from("u\0");
    onJobRemoved = new JSCallback((message: Pointer) => {
      if (sd.sd_bus_message_skip(message, ptr(skipId)) < 0) return 0;
      const path = readString(message, OBJECT_PATH_TYPE);
      readString(message); // Skip the unit name. Match the job path and the replying manager.
      const result = readString(message);
      if (path && result) {
        const job = senderOf(message) + path;
        if (state.reply === undefined || (state.reply.kind === "queued" && state.reply.job === job)) {
          state.jobs.set(job, result);
        }
      }
      return 0;
    }, HANDLER);
    onReply = new JSCallback((message: Pointer) => {
      const sender = senderOf(message);
      if (sd.sd_bus_message_is_method_error(message, null) > 0) {
        // A manager reply has a unique bus sender. Local transport errors are not denials.
        const rejected = sender.startsWith(":") && (
          sd.sd_bus_message_is_method_error(message, ptr(ACCESS_DENIED)) > 0
          || sd.sd_bus_message_is_method_error(message, ptr(AUTHENTICATION_REQUIRED)) > 0
        );
        state.reply = rejected ? { kind: "denied" } : {
          kind: "failed",
          reason: readString(message) || "systemd returned an error without details",
        };
      } else {
        const path = readString(message, OBJECT_PATH_TYPE);
        state.reply = path ? { kind: "queued", job: sender + path } : {
          kind: "failed",
          reason: "systemd did not return a job path",
        };
      }
      return 1;
    }, HANDLER);

    // Install the match before requesting the restart so a fast job cannot be missed.
    check(sd.sd_bus_match_signal(
      connection, null, ptr(SYSTEMD), ptr(MANAGER_PATH), ptr(MANAGER),
      ptr(Buffer.from("JobRemoved\0")), onJobRemoved.ptr, null,
    ), "watch systemd jobs");
    check(sd.sd_bus_message_new_method_call(
      connection, ptr(request), ptr(SYSTEMD), ptr(MANAGER_PATH), ptr(MANAGER),
      ptr(Buffer.from("RestartUnit\0")),
    ), "create the restart request");
    const message = request[0]!;
    check(sd.sd_bus_message_set_allow_interactive_authorization(message, 0), "disable interactive authorization");
    check(sd.sd_bus_message_append_basic(message, STRING_TYPE, ptr(Buffer.from(`${unit}\0`))), "set the unit name");
    check(sd.sd_bus_message_append_basic(message, STRING_TYPE, ptr(Buffer.from("replace\0"))), "set the job mode");
    check(sd.sd_bus_call_async(connection, null, message, onReply.ptr, null, 0n), "send the restart request");

    for (;;) {
      const reply = state.reply;
      if (reply?.kind === "denied") return "denied";
      if (reply?.kind === "failed") throw failure(reply.reason);
      if (reply?.kind === "queued") {
        const result = state.jobs.get(reply.job);
        if (result === "done" || result === "skipped") return "done";
        if (result) throw failure(`systemd job finished with result '${result}'`);
      }
      if (check(sd.sd_bus_process(connection, null), "read the system bus") === 0) {
        check(sd.sd_bus_wait(connection, WAIT_FOREVER), "wait for the system bus");
      }
    }
  } finally {
    sd.sd_bus_message_unref(request[0]!);
    sd.sd_bus_close(bus[0]!);
    sd.sd_bus_unref(bus[0]!);
    onReply?.close();
    onJobRemoved?.close();
    lib.close();
  }
}
