# Orca Flutter

Flutter and Dart support for [Orca](https://orca.dev), modeled on the `Dart-Code.flutter` and `Dart-Code.dart-code` VS Code extensions. Orca plugins cannot load VS Code extensions, so this is a separate plugin that covers what Orca's plugin API allows.

Status: early. The pure logic is tested against the real `flutter` and `dart` CLIs. The sidebar, the DevTools pages and the widget preview were checked inside a running Orca. A full run on a device (debug session events in the sidebar, the VM service toggles through the panel) was only checked in parts: the toggles against a real VM service, the sidebar without a session.

## What it does

| Area | Features |
| --- | --- |
| Run | `flutter run`, profile, release and attach on the selected device, and Rerun. One run per plugin; Run focuses the existing terminal in the same workspace. Switch back to the original workspace to control or stop its run before starting another. Reload on save only targets Dart files inside the running debug workspace. Appends the args of the selected `.vscode/launch.json` entry and runs its `preLaunchTask` first. |
| Hot reload | Reload, restart and stop from the palette, shortcuts or panel. Optional reload on save. |
| Debug tools | Widget inspector (and cancel), debug paint, repaint rainbow, slow animations, debug banner, baselines, performance overlay, platform, brightness, screenshot, widget and render tree dumps. The ones without a `flutter run` key go through the VM service, like Dart-Code. |
| Flutter sidebar | `Flutter: Open Sidebar` opens the same sidebar the VS Code extension shows (Debug Sessions, Devices, DevTools, DevTools Extensions) in a browser tab inside Orca, split to the right. DevTools draws it; the plugin provides the `Editor` service in the Dart Tooling Daemon (devices, debug sessions, select device, enable platform, hot reload and restart, open DevTools page, navigate to code). |
| DevTools | Inspector, Performance, CPU Profiler, Memory, Network, Logging, App Size, Deep Links, DTD Tools and the extensions of your packages (`/<name>_ext`) open in a tab inside Orca, connected to the running app. The plugin starts its own DTD and DevTools server, and registers the app's VM service in DTD. |
| Widget Preview | `Flutter: Start Widget Preview` runs `flutter widget-preview start --machine --web-server` wired to the same DTD and DevTools server, and opens it in a tab inside Orca. |
| Devices | Device list from `flutter devices --machine` with the selected one marked, "Enable web/macos/android for this project" for the platforms of your devices and emulators that the project lacks (`flutter config --enable-<p>` if disabled, then `flutter create --platforms <p> --empty .`, as Dart-Code does), emulator list and launch. Pressing the device in the status bar switches to the next one. |
| Status bar | Selected device and run state (idle, starting, running, reloading, restarting). |
| Problems | `dart analyze` results in a list. Clicking a problem opens the file. Dart Fix and Dart Format buttons. |
| Project | Pub get, upgrade, outdated and add (and add dev), build_runner, gen-l10n, clean, get and clean for all projects, dart doc, tests and coverage, Flutter doctor, upgrade and create, open in Xcode and Android Studio, copy the VM service and DTD URIs. |
| Files | Dart syntax highlighting, and New Dart file, StatelessWidget, StatefulWidget and AnimationController widget in the tab bar + menu. |

## FVM

Every command runs through `fvm flutter` and `fvm dart` when the project pins a version with `.fvmrc` (or the legacy `.fvm/fvm_config.json`) in the project or a parent folder. Otherwise it uses `flutter` and `dart` from PATH. The `sdkMode` setting forces one or the other.

## Install

The plugin runs code in a worker, so Orca asks for approval. From the plugin folder:

```
orca plugin dev load .
orca plugin dev load . --approve <fingerprint>
```

Orca prints the fingerprint on the first call. After a change that adds access, reload with `orca plugin dev reload . --approve <fingerprint>`.

## Use

Select a workspace, then use any of these:

- The Flutter panel in the right sidebar, with a button for every action.
- The command palette (`Ctrl+Shift+J`): type `Flutter`.
- Shortcuts: Run `Ctrl+Shift+X`, Hot Reload `Ctrl+Shift+L`, Hot Restart `Ctrl+Shift+K`, Doctor `Ctrl+Shift+S`, Run Tests `Ctrl+Shift+U`, Create Project `Ctrl+Shift+P`. They are Cmd on macOS.

Settings, under the plugin in Orca's Settings:

| Setting | Default | Effect |
| --- | --- | --- |
| `hotReloadOnSave` | on | Sends `r` to the running app after an explicit save of a Dart file. Autosave does not trigger it. |
| `formatOnSave` | off | Runs `dart format` on a Dart file before an explicit save. |
| `sdkMode` | auto | `auto` follows the FVM pin, `fvm` always uses FVM, `flutter` never does. |

## Launch configurations

Orca has no launch contribution point, so Run reads the workspace's `.vscode/launch.json` and
`.vscode/tasks.json`, like Dart-Code:

- The **Configuration** section at the top of the panel lists every `dart`/`flutter` entry. Click one to
  select it. Device and configuration choices are stored per workspace and resolved again on each run.
- Run, Profile, Release and Attach append that entry's `args` (`--flavor uat --no-dds` …) and run its
  `preLaunchTask` command before `flutter run`: `./setup_env.sh uat && fvm flutter run --flavor uat -d <device>`.
- `preLaunchTask` matches a `label` in `.vscode/tasks.json`; a task with no `command` is skipped.
- No entry selected: plain `flutter run`, as before.
- Supports `program` (Flutter target), `cwd` inside the workspace, `toolArgs`, `deviceId`, `flutterMode`, `request: attach`, and string task arguments. Explicit target/device flags take precedence over configuration fields, then the panel device. Run honors `flutterMode`; dedicated Profile/Release actions override it.
- `${workspaceFolder}`, `${workspaceRoot}` and `${workspaceFolderBasename}` expand in launch paths, arguments and environment values. VS Code commands, inputs and task dependency graphs are not implemented.
- `env` accepts string values on POSIX terminals. The terminal command includes these values and can enter shell history. Do not put credentials in the configuration.
- The task command comes from the repository and runs unreviewed in the terminal. It is shown in the
  panel and when you select the entry, so select entries only in repositories you trust.
- Chaining uses `&&`, so Windows needs PowerShell 7+ (Windows PowerShell 5.1 has no `&&`).
- A `launch.json` or `tasks.json` that does not parse fails Run with the parse error instead of falling back to plain `flutter run`.

SSH workspaces have no local files, so the list is empty there.

## Limits

Orca has no contribution point for these, so they are not part of the plugin:

- Breakpoints and stepping in the editor. DevTools has a debugger page, and it opens in a tab.
- Completion, hover and quick fixes (no language server support).
- Inline snippets. Templates for new files replace them.
- Commands on the active editor file (go to super, imports, tests, sort members, toggle comment kind, fix all in workspace).
- The Flutter Property Editor. The page needs the cursor position of the active editor (`Editor.getActiveLocation`) and the analysis server over DTD. Orca gives plugins no cursor events, so it loads and never shows a widget.
- Panels inside the Orca sidebar for DevTools. A panel frame cannot embed a page (`frame-src 'none'`, no network), so DevTools, the sidebar and the widget preview are browser tabs opened with `orca tab create`. This needs the `orca` CLI; the plugin looks for `ORCA_CLI`, the macOS app bundle and `orca` on PATH.
- DevTools pages and the sidebar need a local workspace, since the plugin starts `dart tooling-daemon` and `dart devtools` there. They stop when the worker restarts; pids are kept in plugin storage and stopped on the next start.

Also not implemented: an explicit SDK path (PowerShell and cmd quote differently), creating emulators, opening in Android Studio or Xcode.

Device and emulator listing and FVM detection work on local workspaces only. SSH workspaces use plain `flutter`.

## Development

```
node --test src/*.test.mjs
orca plugin validate .
```

The tests check the parsers against real CLI output, `dart format` through the real `dart`, and that the manifest, the worker and the panel agree on command and request names.

`submodules/Dart-Code` and `submodules/Flutter` are the upstream extensions, kept as reference. The plugin never reads from them directly. `scripts/sync.sh` updates them, copies the Dart grammar and license into `syntaxes/`, regenerates `templates/` from the Dart-Code snippets and validates the manifest.

Orca's Git tree reader rejects submodules in an installed plugin. Publish from a branch or tag that does not contain `submodules/`.

## Credits and license

MIT, see `LICENSE`. The Dart grammar in `syntaxes/dart.tmLanguage.json` comes from `dart-lang/dart-syntax-highlight` (BSD-3, see `syntaxes/dart-LICENSE.txt`). The file templates are built from the Dart-Code snippets. The icon is the Flutter logo, a Google trademark.
