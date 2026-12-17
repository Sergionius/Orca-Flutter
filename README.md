# Orca Flutter

Flutter and Dart support for [Orca](https://orca.dev), modeled on the `Dart-Code.flutter` and `Dart-Code.dart-code` VS Code extensions. Orca plugins cannot load VS Code extensions, so this is a separate plugin that covers what Orca's plugin API allows.

Status: early. The pure logic is tested against the real `flutter` and `dart` CLIs. The sidebar, the DevTools pages and the widget preview were checked inside a running Orca. A full run on a device (debug session events in the sidebar, the VM service toggles through the panel) was only checked in parts: the toggles against a real VM service, the sidebar without a session.

## What it does

| Area | Features |
| --- | --- |
| Run | One managed `flutter run --machine` or `flutter attach --machine` process per local workspace. Switching workspaces changes the controls without stopping the other apps. Recent output and build progress appear in the panel. |
| Hot reload | Reload and restart use the running app ID and wait for a successful `app.restart` result. Stop waits for process exit. Optional reload on save. |
| Debug tools | Widget inspector (and cancel), debug paint, repaint rainbow, slow animations, debug banner, baselines, performance overlay, platform, brightness, screenshot, widget and render tree dumps. Debug toggles use the VM service; screenshots use the Flutter CLI. |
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

Select a local Flutter workspace. Choose the package (in a monorepo), configuration, device and mode, then press **Run**. Use **Run output** for recent logs. The managed processes belong to the plugin worker, not a terminal: stop them before reloading the plugin. Sessions are not restored across worker restarts.

The sidebar icon is global. In workspaces without a Flutter SDK dependency the plugin hides the status items and skips device discovery. **Check again** rescans after creating a project. Discovery checks up to 500 directories, four levels deep, skipping hidden, generated and symlinked directories.

Controls:

- The Flutter panel in the right sidebar, with a button for every action.
- The command palette (`Ctrl+Shift+J`): type `Flutter`.
- Shortcuts: Run `Ctrl+Shift+X`, Hot Reload `Ctrl+Shift+L`, Hot Restart `Ctrl+Shift+K`, Doctor `Ctrl+Shift+S`, Run Tests `Ctrl+Shift+U`, Create Project `Ctrl+Shift+P`. They are Cmd on macOS.

Settings, under the plugin in Orca's Settings:

| Setting | Default | Effect |
| --- | --- | --- |
| `agentBridge` | on | Exposes a private Unix socket for your local account while a package runs. Re-launch after changing this setting. |
| `agentRefresh` | on | Handles Flutter Agent Refresh v1 requests during managed debug sessions. Requires `agentBridge`. |
| `hotReloadOnSave` | on | Reloads or restarts the matching debug app after an explicit save of a Dart file within its root. Autosave does not trigger it. |
| `formatOnSave` | off | Runs `dart format` on a Dart file before an explicit save. |
| `sdkMode` | auto | `auto` follows the FVM pin, `fvm` always uses FVM, `flutter` never does. |

## Local agents (macOS and Linux)

Start a debug app in Orca. From a development checkout, put the CLI on PATH once (Node 20+):

```sh
mkdir -p ~/.local/bin
ln -s "$PWD/bin/flutter-toolkit.mjs" ~/.local/bin/flutter-toolkit
```

Run inside the Flutter package or pass `--project /path/to/package`. No VS Code, TCP server, agent account or cloud API is needed. The CLI resolves the nearest `pubspec.yaml` and only contacts that package, even when a different Orca tab is active.

```sh
flutter-toolkit status --json
flutter-toolkit logs
flutter-toolkit reload
flutter-toolkit restart
flutter-toolkit refresh lib/widgets/header.dart lib/models/user.dart --json
```

`refresh` takes an explicit list of changed files relative to the current directory (or `--project`). It skips unrelated files, prefers restart for startup, DI, routing, models, generated code, assets, localization and pubspec changes, and otherwise reloads Dart UI code. It does not inspect arbitrary diffs, run pub get, regenerate code, or rebuild native plugins. Use `restart` explicitly for structural changes and a fresh Run after native changes. Restart resets app state. Exit 0 = success or skipped, 2 = usage, 3 = no session, 6 = failure. `logs` is the recent app output and may contain sensitive application data; do not share it blindly.

The optional [Flutter Agent Refresh](https://github.com/Sergionius/flutter-agent-refresh) client already decides when a Pi, Claude Code or Codex turn is complete and which operation to request. Its default sender writes `.dart_tool/pi_flutter_refresh/request.json`; the plugin checks the request ID, age, package and mode, then replies under `responses` only after a Flutter response. No agent configuration is installed automatically. Use a single responder per project: close the VS Code workspace or turn off its bridge if Orca is managing the session. Sender output may still refer to Dart-Code. Do not schedule an extra CLI refresh in a turn already covered by automatic refresh. Agents without that client can invoke `flutter-toolkit refresh` once after editing. Only the signal directory is watched, not all project files.

## Local build

Stop the current app, select a launch configuration if needed and expand **Local build**. Choose debug or release APK, release Android App Bundle, or release IPA (macOS with Xcode and signing configured). Click **Build** to start, or **Cancel** while running. The panel shows recent output and the standard output directory. This is separate from the Run mode. The configuration supplies cwd, environment, pre-launch task, target, flavor, dart defines, build name and number; debugger and device flags are ignored. Review the project scripts before building. Flutter uses the project's signing settings. A successful local build does not verify store eligibility, upload anything or invoke CDT.

## Launch configurations

Run reads the selected package's `.vscode/launch.json` and
`.vscode/tasks.json`, like Dart-Code:

- The **Configuration** section at the top of the panel lists every `dart`/`flutter` entry. Click one to
  select it. Device and configuration choices are stored per workspace and resolved again on each run.
- Run, Profile, Release and Attach append that entry's `args` (`--flavor uat --no-dds` …) and run its
  `preLaunchTask` command separately before starting Flutter. A nonzero task exit cancels the launch.
- `preLaunchTask` matches a `label` in `.vscode/tasks.json`; a task with no `command` is skipped.
- No entry selected: `flutter run --machine` with the selected mode and device.
- Supports `program` (Flutter target), `cwd` inside the workspace, `toolArgs`, `deviceId`, `flutterMode`, `request: attach`, and string task arguments. Explicit target/device flags take precedence over configuration fields, then the panel device. Run honors `flutterMode`; dedicated Profile/Release actions override it.
- `${workspaceFolder}`, `${workspaceRoot}` and `${workspaceFolderBasename}` expand in launch paths, arguments and environment values. VS Code commands, inputs and task dependency graphs are not implemented.
- `env` and arguments are passed directly to the Flutter child process, not through terminal history. The `preLaunchTask` command itself runs in a separate shell. Review it before starting a project and use trusted repositories only.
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

Managed sessions, device discovery and FVM detection require local workspaces. The worker must be able to start Flutter or FVM directly from PATH. Tested on macOS, not with Windows `.bat` launchers.

## Development

```
orca plugin test .
orca plugin check .
orca plugin validate .
```

The tests check the parsers against real CLI output, `dart format` through the real `dart`, and that the manifest, the worker and the panel agree on command and request names.

`submodules/Dart-Code` and `submodules/Flutter` are the upstream extensions, kept as reference. The plugin never reads from them directly. `scripts/sync.sh` updates them, copies the Dart grammar and license into `syntaxes/`, regenerates `templates/` from the Dart-Code snippets and validates the manifest.

Orca's Git tree reader rejects submodules in an installed plugin. Publish from a branch or tag that does not contain `submodules/`.

## Credits and license

MIT, see `LICENSE`. The Dart grammar in `syntaxes/dart.tmLanguage.json` comes from `dart-lang/dart-syntax-highlight` (BSD-3, see `syntaxes/dart-LICENSE.txt`). The file templates are built from the Dart-Code snippets. The icon is the Flutter logo, a Google trademark.
