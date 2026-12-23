# Workspace and provider icons

Workspace icons make repositories easier to recognize in the sidebar
and the dashboard. Provider icons are selected automatically from the
workspace's configured provider.

When you create a Git workspace, Clanky tries to copy an icon from the repository
on its execution host. It checks the repository root before subdirectories and
prefers logo, icon, and favicon names, in that order. Within each name group, it
prefers SVG, then PNG, then ICO. If no usable image is found, the workspace keeps
the default mark: its initial on a background color derived from its name.

## Set a workspace icon

Open the workspace settings and use the **Icon** row in **General**. You can:

- Choose **Search** to look for repository icons, then preview and select a
  candidate. Choose **Search again** to refresh the candidates.
- Upload an SVG, PNG, or ICO file from your computer, up to 4 MB. PNG files are
  converted to ICO when saved.
- Import an SVG, PNG, or ICO from a public HTTP(S) URL. Clanky validates and
  copies the image for preview; it does not hotlink the remote file.
- Remove the current icon and return to the default workspace mark.

Choosing a file, selecting a repository candidate, or confirming removal
previews the change and enables the workspace settings **Save** action.
Choose **Save** to apply it with your other settings, or **Undo** beside the
icon to restore the saved icon. Leaving with pending changes asks whether to
discard them. If saving the icon fails, the selection stays pending so you can
retry; any other settings already saved remain applied.

For Git workspaces, Clanky searches by `.svg`, `.png`, and `.ico` extension
within that workspace's Git repository on its selected execution host; it does
not scan the rest of the host or filter by filename. Discovery includes tracked
files and unignored untracked files, but excludes ignored files. Up to 200
candidates are shown, with an indicator when there are more. Repository
discovery is not available for directory-only workspaces; local upload and URL
import remain available.

Selecting a repository candidate captures its image contents for the
preview and pending change. Saving keeps that same image even if you also
change the execution host or the source file changes before you save.
Icon-only saves do not require an available execution host for uploads or
removal.

URL imports are limited to public HTTP(S) URLs without embedded credentials.
Local, private, link-local, and metadata-service destinations are rejected,
including redirect targets. Imports have a 5-second timeout, allow at most
three redirects, and are limited to 4 MB. Clanky checks the image format
before showing the preview; PNG is converted to ICO when saved.

Saved icons are copied into private Clanky storage. The workspace does not
depend on the source file remaining in the repository or the remote URL
remaining available, and later changes to either source do not change the
saved icon. Select or import it again to refresh the copy. SVG content is
preserved unchanged, using the same image recognition as Code Explorer.
Rendering follows the browser's SVG image support. The saved image is available
only to users authorized for that workspace.

Temporary icon-loading failures are retried without restarting the app or
reselecting the image. Failed images get one automatic retry while the app is
visible and online, then another opportunity when it returns to the foreground,
regains focus, or comes online. Recovery renews the image resource when needed;
it does not change the stored icon or extend its authorization.

## Provider icons

Provider icons follow the provider configured for the workspace.
OpenCode, Codex and GitHub Copilot have distinct icons. Claude Agent and
unrecognized provider names use a generic conversation icon.

The workspace icon appears beside the workspace name. In chat lists, the
provider mark follows the item type, such as **Chat**, in the sidebar and
dashboard. Dashboard cards show the activity age on the left and the item
type/provider on the right of a full-width footer, independently of the
status label's width.
