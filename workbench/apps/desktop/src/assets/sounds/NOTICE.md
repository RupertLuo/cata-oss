# Bundled sounds

Both samples come from [akx/Notifications](https://github.com/akx/Notifications), which is
**dual-licensed CC Attribution 3.0 Unported OR CC0 1.0 Public Domain**. We take them under **CC0**,
so shipping them in a closed-source build carries no attribution or share-alike obligation. The
author asks only that credit be given where convenient — hence this file.

| File | Upstream | Plays when |
| --- | --- | --- |
| `turn-complete.ogg` | `OGG/Polite.ogg` | a turn ends and the agent hands control back |
| `approval-needed.ogg` | `OGG/Information_Bell.ogg` | an approval request arrives and blocks the run |

The two differ in character on purpose. Completion is routine and frequent, so it is short and sits
under the conversation; an approval blocks the run until you answer, so it is more insistent. Volume
and trigger live in `features/common/alert-sounds.ts` and
`features/settings/notification-preferences.ts`.

Why not the obvious candidate: freedesktop's sound theme defines a `complete` event meaning exactly
"a task has completed", but that theme is a mix of GPL-2.0 and CC-BY-SA-3.0, and its share-alike
terms are a poor fit for a bundled product asset. KDE hit the same wall building its Ocean theme and
settled on "CC0 samples or synthesis only" for the same reason.

To swap either sound, replace the file in place. Keep them short and quiet — they fire on every turn,
so anything with a long tail or a sharp attack wears out fast.
