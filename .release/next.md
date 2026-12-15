<!--
The hand-written part of the next release: what is new, why it matters, and
what an upgrade needs. It is placed above the list of commits in the GitHub
release and in CHANGELOG.md.

Write below this comment. Use "###" for headings -- "##" is the level of the
version itself. A release with nothing written here is refused. A beta from
dev keeps the text; the stable release from main empties this file again.

Nothing inside an HTML comment is published.
-->

### Dialogs answer to Return

- **Confirmations can be answered from the keyboard.** Return confirms a question where
  nothing is lost, such as starting containers, checking for updates or pulling an image.
  Where something is removed or stopped — containers, images, volumes, networks, a client,
  a project, a prune — focus starts on Cancel, so Return cancels and going ahead takes Tab
  first. Before, every dialog put the focus on its × button, and Return closed it.
- **Stopping containers is asked like a deletion**, with a red button and focus on Cancel.
  Nothing is lost by a stop, but what the containers serve is gone until they start again.
  Starting stays a plain question that Return confirms.

### Fixed

- **Escape in "Add Client" no longer throws away what was typed.** It left the wizard even
  from inside a field and without a question. Now Escape, Cancel and the sidebar ask first
  once anything has been entered, as every editor does.

### Dependency updates

- `@stefgo/react-ui-components` 4.12.1 → 4.13.0
