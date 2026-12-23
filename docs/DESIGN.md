# Design of the public pages

Three pages, one terminal: the shell (`index.html`), the replay (`REPLAY.html`) and the morning report (`MORNING_REPORT.html`).
A visitor walks into the crew's night, looks around with the keyboard, the mouse or a thumb, and everything they touch is real data
from a real log.

## Colours, each with one job

| Name | Value | Job |
| --- | --- | --- |
| night | `#0A0F14` | page |
| panel | `#10181F` | panels |
| raised | `#17222B` | hovered, selected, inputs |
| line | `#263641` | borders |
| text | `#E6EEF3` | text |
| slate | `#7D99AA` | quiet text: times, labels, hints |
| cyan | `#66F4FF` | merged, done, the prompt, the playhead, focus |
| blue | `#66C4FF` | what you can open or run: links, commands, item ids |
| amber | `#FFC067` | given up, or waits for a person |
| coral | `#FF8573` | only: broke someone's code, or the plug is pulled |

Never colour alone: merged is `●` or `✓`, given up is `×`, needs a person is `▲`, a restart is `┆`. No gradients, no glow, no shadows, no
rounded cards (radius 2px at most), no fake window buttons.

## Type
One family everywhere: `ui-monospace, "Cascadia Code", "JetBrains Mono", "SF Mono", Menlo, Consolas, monospace`. Base 15px/1.55. Sizes: 13, 15, 18, 28.
Weight 400 and 700. Prose at most 84ch wide. `font-variant-ligatures: none`. No outside fonts or files.

## Shared parts
- **Panel:** 1px border in `line`, with its title sitting in the top border like `┌ log ─────`. The focused panel has a cyan border and title.
- **Status bar:** fixed at the bottom of every page, like tmux: `night-crew` in a cyan block, then the windows `1:shell 2:replay 3:report 4:log 5:video
  6:code` as real links (the current one inverted, with `*`), and at the right a short state text. Keys `1` to `6` open them where the page doesn't use
  digits itself. A window without a known address is left out. On a phone the bar scrolls sideways.
- **Key hints:** a key looks like `[space]`, in slate, next to what it does. Every key also has something to click or tap, at least 40px high on a phone.
- **Cursor:** a solid cyan block that blinks once per second, only where typing works.

## Behaviour
- Everything works with the keyboard alone, with the mouse alone, and by touch. Focus is always visible (2px cyan outline).
- `prefers-reduced-motion`: no typing effect, no blinking, no power-off animation; the end state shows at once.
- Without JavaScript every page still shows its content; controls that need it are hidden.
- One file per page, no request to anywhere (the Content-Security-Policy of the replay page applies to all three), no `innerHTML` with data: text goes in
  with `textContent`.
- Numbers and sentences come from the log. What is played back is called a replay, never "live".

## Words
Plain and short. The crew speaks in the crew notes only. Buttons say what happens: "Copy command", "Jump to 02:14".
