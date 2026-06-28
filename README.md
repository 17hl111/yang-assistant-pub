# YANG-Lint extension README

This VS Code extension is designed to reduce the workload of engineers when creating or modifying YANG models. It works for any organization, and its AI features integrate with any OpenAI-compatible LLM API.

Key capabilities include:
- Rule-based linting. The extension ships with embedded rule files (editable later by users). When a YANG file violates a rule, diagnostics are surfaced through VS Code's built-in warning/error workflow.
- Backward compatibility checks. When updating (not creating) a YANG model, the extension warns about changes that break compatibility with the baseline model.
- AI change summary. By calling an OpenAI-compatible LLM API, the extension provides a concise summary of changes and risk/impact guidance when you modify YANG models.
- YANG diff tool report. Runs a pyang-based compatibility diff tool, opens `final_report.json`, and can generate an AI summary of that report using the same AI model settings.
- OAS generator. The extension can build and run a containerized watcher that monitors a workspace folder of YANG modules, regenerates Swagger and OAS artifacts on change, and opens a live preview for `oas3.json` or `filtered-oas3.json` with quick switches and status indicators.
- YANG import UI. A dedicated UI lets you import third‑party YANG models from a local folder or from `www.yangcatalog.org`, and save them into a chosen local path for easy reuse.

Note: The extension relies on the existing “YANG” syntax highlighter by `marko2276` for YANG language highlighting, rather than re‑implementing it. Thanks to the author for the mature highlighter.

## Features

### 1) Rule checks (baseline + create)

Rule checks focus on baseline and create modes. Baseline rules apply to both new and existing modules, covering foundational requirements such as naming conventions that must always be satisfied. When you are creating a new YANG model, create mode is active and both baseline and create rules are enforced together.

![Rule checks example](images/rules-example.png)

### 2) Backward compatibility checks (update)

When you start modifying an existing module, first click the status bar action "Set as baseline" in the bottom-right to capture a baseline snapshot for this file. (This baseline snapshot is different from the baseline rule set described above.) From that point on, changes are compared against the captured baseline. If an update rule is violated, the extension treats it as a backward compatibility issue and raises warnings or errors.

<img src="images/set-as-baseline.png" width="280" alt="Set baseline example" />

### 3) Ruleset updates and custom rule directory

The extension continuously updates the bundled rulesets (baseline.yaml, create.yaml, update.yaml). By default, rules are stored under `.vscode/yang-lint/rulesets` in the current workspace, and each ruleset bundle has a version number. When a newer ruleset bundle ships, the extension prompts whether to overwrite the existing rules. If you accept, the previous rules are moved to `.vscode/yang-lint/rulesets.backup.YYYYMMDD-HHMMSS`. Multiple backups may exist.

You can also use your own rules by setting `yangeditor.ruleDir` in "Preferences: Open Workspace Settings" to a folder path. The folder must contain the following files with the same names: `baseline.yaml`, `create.yaml`, `update.yaml`, and `schema.json`. The `schema.json` file is used to validate that your rules match the expected format. When a custom rule directory is configured, the extension uses it instead of the default `.vscode` ruleset directory; otherwise, the default directory is used. The path can be absolute, workspace‑relative, `file://` URI, or use `~` / `$HOME` for the home directory.

![Ruleset reset warning](images/reset_warning.png)

### 4) One-click rule set switch (baseline + create / baseline + update)

You can switch the active rule set between baseline + create and baseline + update. Use the status bar button "Rule Set: baseline + create/update" in the bottom-right, or run the command "YANG: Toggle Rule Set".

![Rule set status bar](images/status-bar.png)

### 5) AI change summary (update only)

In update mode, after setting a baseline snapshot, you can generate an LLM report that summarizes what changed, the likely impact, and potential risks. To enable this, prepare an API key for your OpenAI-compatible AI service and run the command "YANG: Enter AI API key" once; otherwise the summary request will fail. If no model has been selected yet, the extension will prompt you to choose one from the available models; you can change it later via "YANG: Choose AI models". To generate a report, click the "AI change summary" status bar button in the bottom-right. Once you entered your API key and selected your prefered models, the extension will remember your decision and no need to enter or select again. 

<img src="images/AI-change-summary.png" width="420" alt="AI change summary" />

### 6) OAS generator (containerized watcher + live preview)

The OAS generator builds and runs a containerized watcher that monitors your YANG workspace and continuously regenerates API artifacts. It produces `swagger.json`, `oas3.json`, and (optionally) `filtered-oas3.json`, and opens a live preview inside VS Code. A status bar item shows container state and the current preview target, and you can switch between `oas3.json` and `filtered-oas3.json` from the status bar.
The watcher Docker image is bundled with the extension, so you do not need to author a separate Dockerfile. A running Docker engine is required for the extension to build the image and start containers.

To run it, use the command "OAS Generator: Build & Run Watcher". The extension will prompt for:
- HOST_MODULES_DIR: the local folder to mount into the container
- MODULES_SUBDIR: the relative path under the mounted folder that contains `.yang` files
- MODEL_FILE_NAME: the main `.yang` file to generate from
- ANNOTATION: true/false to enable the filtered OAS pipeline

Design details and helper commands:
- If the configured image is missing, the extension can build it for you.
- Container naming is workspace-scoped to avoid conflicts.
- Output and logs can be opened via "OAS Generator: Open 'output' Folder" and "OAS Generator: Open Log file".
- You can rebuild the image or stop containers with "rebuild OAS GENERATOR image" and "OAS Generator: Stop Container".
- The status bar action "OAS: ..." toggles annotation output and refreshes the preview.

![OAS generator](images/oas-generator.png)

### 7) Import third-party YANG models (YANG import UI)

The "Open YANG import UI" command provides a dedicated interface for importing third-party YANG modules. You can add local folders as sources or search `www.yangcatalog.org`, then select modules and import them into a chosen local directory in your workspace. This creates a curated, reproducible local library of dependencies so you can lint, edit, and reference external models without manually downloading files.

After import, the extension writes the selected modules into your target folder and tracks them in a local manifest, making future updates and re-imports straightforward. This is especially useful when your model depends on standard or vendor YANG modules that are not already present in your repo. Local search matches module name, file name, or workspace‑relative path.

![YANG import UI](images/import.png)

### 8) YANG diff tool report (pyang plugin + AI summary)

The command "generate YANG diff tool report" runs a pyang-based compatibility diff on two YANG versions. On first use, the extension checks for `pyang` and prompts to install it if missing. It also installs the bundled `yang_comparator_lite-1.0.0-py3-none-any.whl` (and required Python dependencies) via pip.

The command then prompts you to pick:
- OLD YANG file (`--old-version`)
- NEW YANG file (`--new-version`)
- Output directory (`--output-dir`, optional — defaults to `<workspace>/output` and will be created if missing)

The OLD/NEW dependency folders are inferred automatically from the selected files (their parent directories).

After the run, the extension opens `final_report.json` in a webview. That view includes an "AI_diff_report_summary" button. Clicking it sends the report to the same AI model used by "AI change summary"; the AI summary opens in a new webview and is saved as `final_report_summary.txt` in the output directory.

### 9) Command Center (one-page command panel)

The Command Center provides a single, searchable panel that lists all extension commands as buttons. It is designed to feel like a command palette but with visible, clickable actions. Use it to quickly discover and run commands without remembering exact names.

Interaction details:
- Open it with `YANG: Command Center`.
- Use the search box to filter by command title, ID, or category.
- Commands are grouped by category (derived from the command category or the title prefix).
- Click "Run" to execute the command immediately.

## Helper functions (built-in + custom)

Helper functions are managed independently from the ruleset directory. All helper files live under:

- `.vscode/helper_function/`

Key files and behaviors:

- `helpers.builtin.js` (read-only): built-in helper implementations shipped with the extension.
- `helpers.d.ts` (read-only): type hints for custom helpers.
- `helper_edit.d/*.js`: your custom helpers. Add a new file or edit existing ones to override built-ins.
- Effective helpers are shown via a read-only view command (see Commands below).
- `yangeditor.customHelpersEnabled` must be set to `true` to load custom helpers.

If a custom helper has the same name as a built-in helper, the custom one overrides it.

## Requirements

- An API key for an OpenAI-compatible AI service and a selected model are required for the AI change summary feature.
- Python and pip are required for the YANG diff tool; `pyang` and the bundled comparator plugin are installed automatically when you first run the command (if you approve the prompt).
- Docker must be installed and the engine running for the OAS generator.
- The extension activates when a workspace is opened; some status bar items appear only when a YANG file is open.
- The OAS generator requires an opened workspace folder (a complete project directory), not just a single file.

## Extension Settings

You can click the bottom-right status bar item "YANG Lint: On" to toggle linting. This helps reduce visual noise when too many rule diagnostics affect readability.

Important settings:

- `yangeditor.ruleDir`: override the ruleset directory (default `.vscode/yang-lint/rulesets`).
- `yangeditor.customHelpersEnabled`: enable custom helpers from `.vscode/helper_function/helper_edit.d`.

## Commands

Rules and visibility:

- `YANG: Toggle Rule Set`
- `YANG: Open Rulesets Folder`
- `YANG: Reset Rulesets to Default`
- `YANG: Backup Current Rulesets`
- `YANG: Toggle Rulesets Visibility (Workspace)`
- `YANG: Command Center`

Helper functions:

- `YANG: Open Helpers Edit Folder (helper_edit.d)`
- `YANG: Open Built-in Helpers`
- `YANG: View Effective Helpers (read-only)`
- `YANG: View Built-in Helpers (read-only)`

Command discovery:

- `YANG: Command Center` (opens a command panel with searchable buttons)

## Known Issues

Will keep updating

## Release Notes



### 0.0.1

Initial release of the extension

### 0.0.2 - 0.0.6

Internal test and publish

### 0.0.7 - 0.0.11

Publish and update documentation README.md

---

## Author contact info

Please feel free to contact me if there is any issue or suggestion.

17hl111@queensu.ca

**Enjoy!**
