<!--
The hand-written part of the next release: what is new, why it matters, and
what an upgrade needs. It is placed above the list of commits in the GitHub
release and in CHANGELOG.md.

Write below this comment. Use "###" for headings -- "##" is the level of the
version itself. A release with nothing written here is refused. A beta from
dev keeps the text; the stable release from main empties this file again.

Nothing inside an HTML comment is published.
-->

### A config.yaml with a syntax error stops the start

The server and the agent now refuse to start when `config.yaml` has a syntax error, and the log names the line. Until now
the part that could still be read was used and the rest fell away without a word -- a tab in
the wrong place was enough to switch off a restriction such as `allowed_networks`.

**Before the upgrade**, look for keys that are there twice, tabs used as indentation and quotes
that are never closed: such a file kept working so far and does not any more.

### Outbound clients reconnect the way they should

- Changing the address of a connected outbound client no longer starts an endless loop, in which
  the server opened a new connection every five seconds until it was restarted.
- An agent that closes the connection before it is accepted -- because it only lets in other
  networks, say -- is tried again. Until now the host stayed offline until somebody pressed
  Reconnect.
- An agent that keeps refusing is tried less and less often, up to once a minute, instead of
  every five seconds.

### A failed update brings the old container back

Pull & Recreate and auto-update no longer delete the old container first. It is set aside until
the new one has shown that it runs; if that one ends with an error or reports unhealthy, the old
container is put back and started. An update that is cut short -- the agent restarted, the host
rebooted -- is finished or undone when the agent starts again. Each update takes at least ten
seconds longer for it, and with a health check until the container reports healthy.

This brings back the container, not its data: keep taking backups before major updates.

### Unnamed volumes survive an update

A container whose data lies in a volume without a name -- databases started without a volume of
their own, for example -- keeps that volume when it is recreated. Until now it got a new, empty
one, and the data stayed behind in a volume nobody used any more.

### Updates find every image and the agent finds itself

- Containers whose image is written with a registry port (`registry:5000/app`), with
  `docker.io/` in front or without a tag are now matched with their image. Until now no update
  was found for them, or auto-update passed them over.
- An agent that runs with `network_mode: host` or a `hostname:` of its own recognises its own
  container and updates it through its helper. Until now it could stop itself halfway through
  the update and stay gone. Where an agent cannot tell, it refuses and says so.

### The agent's log no longer contains its token

The agent wrote its auth token to the log with every connection. **Whoever can read those logs
could have used it**: after the upgrade, issue a new one by registering the agent again if its
logs are collected or shared.

### Dependency updates

- `semver` 7.5.4 → 7.8.6
