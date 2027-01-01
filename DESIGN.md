# Design

notras gives the note the largest share of the window. Interface additions should help reading, writing, or finding notes without competing with the document. This document guides new interface choices. Components and styles own exact dimensions, colors, and timing.

## Layout and interaction

The editor is the primary surface. The optional browser occupies a docked column on the left, and the optional note panel docks on the right with the open note's outline, links, and tags. The browser shows one mode at a time: folders, tags, history or pinned. Icons in its band switch the mode. It has no search field, since search lives in the palette. History sorts every note into today, yesterday, previous 7 days or older by when its file was last saved or created, whoever saved it. A row's icon tells the row apart from its neighbors, so a note has the file icon in every mode. The browser sits on the shell fill, and a 1px line divides the note panel from the note. Neither panel is a card. The palette holds note actions such as rename, move, pin, and tags. Prefer an existing action surface before adding another bar or permanent control.

Actions need keyboard access through a shortcut or the palette. Pointer controls need accessible names, visible focus, and an interaction state that remains understandable without hover. Preserve selection, caret position, and undo history when switching views or applying an action to the open document.

Use the same component for the same interaction across surfaces. Multiple entry points can call one operation; they should not acquire separate behavior. Components in `src/components/ui/` own their appearance. Call sites choose placement and supported variants. Extend the owning component when its existing variants cannot express the intended control.

macOS conventions guide desktop interaction. Window dragging and controls must coexist: a draggable band must not swallow a button, input, or tab interaction. Native behavior needs checking in the desktop app because a DOM test cannot establish window dragging or keyboard fidelity.

## Typography and surfaces

Use the system sans stack for interface text and prose, and the system monospace stack for code and machine text. Follow existing component sizes instead of introducing per-control typography. The reading column constrains prose; wide content scrolls within its surface rather than widening the window.

Settings is a window of its own, so the note stays in view while a setting changes it. Its sections sit in a column on the shell fill, and a section's rows sit on the note fill, divided by hairlines. A pick saves at once.

A theme in `src/themes/` owns the palette: every color token, in a dark and a light scheme. `src/styles.css` owns the other interface tokens and the `.typeset-note` preset. Tune the note surface there. `src/typeset.css` is vendored and remains byte-for-byte upstream. The preset owns reading rhythm; components should not recreate it with isolated margins.

Color carries a role. The primary color identifies actions and the current item in a set, such as the outline heading being read or a lit toggle in the note panel. A browser row marks the note that shows with a neutral fill, one step from the shell. The selection color identifies text selection, and the accent identifies active command rows. Use semantic tokens and derive tints from them so every theme and scheme stays consistent. Contrast tests cover declared pairs; inspect rendered interaction states too.

Default is the theme notras opens with. Its dark scheme pairs warm near-black backgrounds with ivory text, and its light scheme uses ivory paper and dark ink. Its primary is pink, its selection blue, and its accent violet. Ayu, Catppuccin, Dracula, Everforest, Flexoki, GitHub, Gruvbox, Nord, One, Rosé Pine, Solarized and Tokyo Night take each role from the theme's own editor port, in its dark and light schemes. Catppuccin pairs Mocha with Latte, Dracula pairs with Alucard, Rosé Pine pairs Main with Dawn, Tokyo Night pairs Night with Day, Gruvbox is the medium contrast with orange as its primary, and Everforest is the medium contrast too. Nord has no light scheme of its own, so its light scheme follows Minimal's Nord: Snow Storm paper with Polar Night ink. A theme whose name is two words is stored as its slug, `rose-pine` or `tokyo-night`, and lists show its name. An upstream ink that misses a contrast floor moves in lightness, keeping its hue. Where a port paints a selection or a code fence on the surface beneath it, the theme takes the nearest step from its own palette. The selection and the code fence then stay apart from the surfaces they sit on. Paper prints in the active theme's light scheme.

Use the existing radius ladder and spacing conventions. Nested radii account for the parent's padding. A new surface should have a clear relationship to the surrounding editor, shell, or floating controls. Avoid adding borders, shadows, and fills that express the same boundary more than once. Menus, dialogs, the palette, toasts and the find bar float. A floating surface has the popover fill, a 1px border, `rounded-lg` and `shadow-popover`. A toast tints the fill by its type. The diagram viewer keeps the card fill its drawing's inks are derived for, while the image viewer shows the image with no surface around it. A dialog's backdrop dims the window below the title bar without blurring it.

The icon master and regeneration instructions live in `CONTRIBUTING.md`. macOS draws the app icon as glass from layers, with the face in the sunset colors on a dark tile in the dark and tinted styles. Every other output is a flat image. Reuse the app's mark component instead of drawing a second interpretation of its geometry. The mark's eyes carry state: flat for a mild warning, such as an empty or unmatched list, and crossed for an error that fills the view. An error beside content that still works stays inline, without the mark.

## Copy and state

Controls and titles use lowercase. Descriptions, help, and error reasons use sentence case. Small section labels become uppercase through CSS. A label that quotes the user's own text, such as a folder or a note title, keeps it as written. Name the action a control performs. A control that opens more input ends with `…`, and so does a loading state, never three periods.

Errors have two parts: the UI names what failed, and the typed failure supplies the reason as a sentence without an error number. Preserve an expected failure's reason rather than replacing it with a generic message. A defect carries no reason written for a person, so it reads "An unexpected error". A failed load needs a visible explanation and a retry where supported. Empty results, loading, and failure are distinct states.

Toast types identify the result: success follows the user's action, information reports news, warning reports unfinished work after a committed change, and error reports a failed action. A persistence failure must remain visible where the user can act on it.

## Motion and accessibility

Motion explains state changes. Pointer-driven dragging tracks the pointer without a transition. The mark's blink, on the welcome screen, is the existing decorative exception. Reduced motion removes decorative movement and transitions while preserving the final state and direct manipulation.

Interactive elements retain visible keyboard focus. Focus is one mark: a 1px solid outline in the ring color from the base layer, with no glow or border change on top. Menu items and palette rows show focus with their highlight fill instead, and the palette's search field shows it with its caret, since the field holds the focus whenever the palette is open. Rows, tabs and scroll areas that sit flush in a clipping container, and a control packed inside a chip, draw it inset; everything else draws it 2px outside. Dialogs keep their accessible title inside the portalled content. Controls remain named when their visible content is only an icon. Validate keyboard operation and native interactions in the running app as well as through component tests.
