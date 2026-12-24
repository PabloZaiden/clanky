# Conversation attachments

Attach any file to a chat or manual Automation run. The picker accepts
all extensions and MIME types. File paste works when the browser exposes actual
files; ordinary clipboard text still inserts text. Browsers may not expose
every operating-system clipboard format.

Up to 20 attachments can be included per message. Clanky does not enforce a
per-file or per-turn byte cap: attachments upload in binary chunks and persist
as chunked binary blobs in the database, streaming to the execution host and on
download. Use the `chunkSize` returned when starting an upload. Each chunk
request is bounded separately; JSON requests carrying inline data or prompt
metadata also have body limits. Neither limit caps the total chunked upload.
Empty non-image files are supported. Model and provider limits still
apply when a provider receives inline images or inspects materialized files.
These rules do not restrict
[provider-generated images](harnesses.md#provider-generated-images).

## Images in question answers

Paste a PNG, JPEG, WebP or GIF into a question's custom text answer to attach it.
The answer keeps the same image thumbnails, full-size preview and removal
controls as the message composer, without an attachment button or toolbox.
Text paste still works normally. You can send text with images or images alone;
numeric answers and questions restricted to offered choices do not accept images.
Explicit text-length and selection constraints still apply.

Each image belongs to the answer where it was pasted. The 20-attachment count
limit applies across the entire question response. Original images remain in
the conversation transcript, including after restart.

Message-based questions send images through the ordinary inline-image pipeline.
Native question callbacks that accept only text instead receive filenames and
absolute paths to image copies on the conversation's execution host. The agent
must open those images with its own tools; model/tool support determines whether
it can inspect them. Copies follow the same ownership, recovery and permanent
deletion rules as other execution-host attachments.
Those references also count toward the callback's text and selection limits.
If they exceed a field or delivery limit, the answer remains pending so you
can shorten the text or remove images before retrying.

## What the agent receives

PNG, JPEG, WebP and GIF retain their inline image behavior and previews. Other
image formats, such as SVG and HEIC, are ordinary files.

Every other attachment, including TXT, Markdown, PDF, office documents, archives
and files without a known MIME type, is copied byte-for-byte to the agent's
execution host. Its prompt receives the original filename and absolute path,
plus the conversation's attachment directory for later turns. Clanky does not
extract text, run OCR, summarize, convert, unpack or execute uploads.

This works independently of provider-native document support. The agent must
use its own tools to open the file; Clanky cannot guarantee that every model
can understand every format.

## Location and privacy

Files live below the conversation's actual execution directory:

```text
<execution-directory>/.clanky-attachments/<owned-context>/<message>/<slot>/<safe-filename>
```

A chat using a worktree uses that worktree. A conversation without Git
uses its selected directory. Mesh transfers write on the selected
execution host, not implicitly on the Clanky controller. Authentication and
execution-host binding checks still apply.

Context/message/slot identifiers are generated independently of supplied names.
Names are made filesystem-safe without changing the bytes or saved original
filename. Identical names in different messages or conversations do not
overwrite each other. Git repositories exclude the managed folder locally
through `info/exclude`; Clanky does not modify the project's `.gitignore`.

API and persisted originals are private per user. Host copies use the
permissions of the execution account: this directory is not a sandbox against
other processes or agents running as that account. The ordinary workspace
filesystem navigation and symbolic-link rules remain unchanged.

## Persistence, downloads and deletion

Conversation history carries attachment references rather than inline bytes.
Non-image files are fetched only when downloaded, so opening a chat does not
transfer its videos, documents or archives. Snapshots, older history and live
messages share this behavior without changing transcript pagination.
Message images and tool previews load automatically when they enter the visible
conversation, not when offscreen history is opened. Click a loaded image to
enlarge it; a failed load remains visible with a retry action. The same behavior
applies to chat, automation-run and saved subagent transcripts.

Attachment reads use the conversation's normal authorization and saved originals,
independently of execution-host working copies. Uploads and provider delivery
still retain their original bytes; viewport loading does not resize or compress
them.
Shared-workspace snapshots and live messages qualify attachment URLs with the
source connection, including saved subagents, so reads reach the owner controller.
Loaded image bytes remain available for enlargement even after a remote
resource ticket expires.

Original bytes remain with the persisted input/history. Clicking a non-image
file in the transcript downloads that original without rendering active HTML
or SVG. An agent's edits to its working copy do not alter the download.

Files survive later turns, disconnects, stops and server restarts. Missing
working copies are recreated from persisted originals before the next prompt;
existing copies are not overwritten, preserving agent edits. Recovery-history
exports point to durable files instead of deleting them with a temporary export.

Moving a chat to Trash retains originals and working copies. Permanent deletion
attempts to clean only that conversation's managed directories on their recorded
hosts. Explicit permanent deletion, Empty Trash and workspace deletion
remove live chat records even if cleanup fails; leftover working copies may need
manual removal. The [retained history](chat-trash.md#recover-and-delete) keeps
message text, not attachment bytes. Automatic expiration retains chats with
incomplete cleanup for retry.

Write or connection failures stop file preparation before provider admission.
No inline-document fallback is attempted, and queued originals remain available
for correction/retry. Ordinary queued messages enter transcript history only
after their files are prepared successfully; a failed unsent group can be
removed from the queue instead of sent.

Markdown/HTML transcript exports do not embed original attachment bytes.
Plan-file import remains a separate operation.
