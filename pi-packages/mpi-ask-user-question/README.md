# mpi-ask-user-question

Registers the `ask_user_question` tool for structured clarification prompts (1-4 questions, 2-4 options each) with dual native rendering:

- **Standard TUI**: Works in any terminal and in upstream Pi with a rounded panel, wide two-column previews, standard and Vim keybindings (`j`/`k`, `h`/`l`, `g`/`G`, `Space`, `Enter`, `n`, `H`/`Ctrl+H`/`Alt+H` temporary hide, `q`/`Esc`).
- **Tern TSP**: Duck-types `TspRenderable` (`renderTsp`, `handleTspEvent`, `getTspFocusId`) so Tern renders a native modal questionnaire with segmented tabs, two-line option cards, side-by-side Markdown previews, and non-modal temporary hide/peek (`Hide [H]` button or `H`/`Ctrl+H`/`Alt+H`) without host coupling.

Every question automatically appends a `Type something.` custom reply row alongside optional per-question and overall notes.
