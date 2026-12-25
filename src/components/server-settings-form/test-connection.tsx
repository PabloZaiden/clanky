/** Test connection action and result display. */

import { useState } from "react";
import { Button } from "../common";
import { FormGroup, SettingsFieldRow } from "@pablozaiden/webapp/web";

type TestResult = { success: boolean; error?: string };

interface TestConnectionProps {
  layout: "fields" | "settings";
  onTest: () => Promise<TestResult>;
  testing: boolean;
  disabled?: boolean;
}

export function TestConnection({ layout, onTest, testing, disabled = false }: TestConnectionProps) {
  const [testResult, setTestResult] = useState<TestResult | null>(null);

  async function handleTest() {
    setTestResult(null);
    setTestResult(await onTest());
  }

  const feedback = testResult ? (
    <span role={testResult.success ? "status" : "alert"} className={testResult.success ? "text-green-600 dark:text-green-400" : "text-red-600 dark:text-red-400"}>
      {testResult.success ? "Connected" : testResult.error ?? "Connection failed"}
    </span>
  ) : null;
  const action = (
    <Button
      type="button"
      size="sm"
      loading={testing}
      disabled={disabled || testing}
      onClick={() => void handleTest()}
    >
      Test
    </Button>
  );
  return layout === "fields" ? (
    <FormGroup title="Connection">
      <div>{action}</div>
      {feedback}
    </FormGroup>
  ) : (
    <SettingsFieldRow settingId="ws-connection-test" title="Connection" feedback={feedback} actions={action} />
  );
}
