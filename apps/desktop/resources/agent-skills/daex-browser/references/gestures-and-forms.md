# Forms, gestures, uploads, clipboard, downloads & dialogs (`daex browser`)

## 1. Targeting & form controls

Prefer `--handle`, `--selector`, `--text-match`, `--test-id`, or `--element`. Use viewport CSS `--x`/`--y` only when no stable DOM target exists. Disabled elements (including `aria-disabled="true"`) are refused.

```bash
daex browser click --tab <id> --handle obs-...:e:1 --text
daex browser click --tab <id> --handle obs-...:e:1 --button right --text  # or `daex browser right-click` for context menus
daex browser fill --tab <id> --selector "input[name=email]" "me@example.com" --text
daex browser fill --tab <id> --selector "input[type=date]" "2026-12-20" --text
daex browser fill --tab <id> --selector "[contenteditable=true]" "Hello world" --text
daex browser fill --tab <id> --selector "#notes" --value "" --text       # intentional empty value
daex browser clear --tab <id> --selector "#notes" --text
daex browser select-option --tab <id> --selector "select#plan" "pro" --text   # or --option-label "Pro" / --option-index 2
daex browser type --tab <id> "into focused field" --text
daex browser key --tab <id> Enter --text                                 # alias: press
daex browser hover --tab <id> --handle obs-...:e:4 --text
daex browser scroll --tab <id> --down 500 --text
```

- **Structured inputs & rich text:** `fill` and `type` natively support `<input type="date|time|datetime-local|month|week|color">` (using the native HTMLInputElement setter + `input`/`change` events so React/Vue controlled inputs update) and `contenteditable` editors (including inside shadow roots and same-origin iframes).
- **Rich-text paste handlers:** `type` inserts text without firing `paste` listeners. When an editor listens for real `paste` (Markdown/rich-text/image paste), write the clipboard and run `paste`:
  ```bash
  daex browser clipboard --text                                 # read clipboard (text + HTML flavor)
  daex browser clipboard write --value "Formatted text" --text
  daex browser paste --tab <id> --selector "#editor" --text     # focuses target & sends real paste
  ```

## 2. Dragging & continuous `--path` polylines

```bash
# Element-to-element drag
daex browser drag --tab <id> --handle obs-...:e:1 --to-selector ".dropzone" --text

# Continuous polyline (2–128 viewport CSS points: semicolon/pipe/space or JSON array)
daex browser drag --tab <id> --path "120,240;220,180;340,260;440,200" --text
daex browser drag --tab <id> --path '[{"x":120,"y":240},{"x":260,"y":180},{"x":400,"y":240}]' --text
```

## 3. File uploads & dropzones

- **Existing `<input type="file">`:** use `upload --selector`:
  ```bash
  daex browser upload --tab <id> --selector "input[type=file]" --file ./shot.png --text
  ```
- **On-demand file picker** (e.g. X/social media buttons that create no `<input>` until clicked): use `upload --trigger` to click the button and supply files to the chooser:
  ```bash
  daex browser upload --tab <id> --trigger "button[aria-label='Add photos or video']" --file ./clip.mp4 --text
  ```
- **Drag-and-drop dropzone only:** use `drop` (dispatches real `dragenter`/`dragover`/`drop` with `DataTransfer`):
  ```bash
  daex browser drop --tab <id> --selector "#dropzone" --file ./report.pdf --text
  ```
  (Note: `upload` requires the local machine's browser — pass `--here` if your chat's browser is on another computer.)

## 4. Downloads, JS dialogs & DOM context

- **Downloads:** saved to the user's Downloads folder. List with `daex browser downloads --text` or wait for the file you just triggered:
  ```bash
  daex browser downloads wait --tab <id> --timeout-ms 30000 --text
  ```
- **JavaScript dialogs:** auto-handled during agent actions so tabs never hang (`alert` and `beforeunload` are accepted; `confirm` and `prompt` are dismissed; dialog text is logged). Pass `--dialog-accept`, `--dialog-dismiss`, or `--dialog-prompt <text>` on `click` or `key` to override the next dialog for that action.
- **Chat context chips:** use `inspect-start`, `select`, `select-current`, and `clear-selection` when attaching DOM context to chat rather than proof.
