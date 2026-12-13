<!--
The hand-written part of the next release: what is new, why it matters, and
what an upgrade needs. It is placed above the list of commits in the GitHub
release and in CHANGELOG.md.

Write below this comment. Use "###" for headings -- "##" is the level of the
version itself. A release with nothing written here is refused. A beta from
dev keeps the text; the stable release from main empties this file again.

Nothing inside an HTML comment is published.
-->

### Bind the agent to one address

An agent on a host with several interfaces can now listen on one of them only: set
`listenHost` in its `config.yaml`, or `DIM_CLIENT_HOST`, to an IPv4 or IPv6 address. The
variable wins over the file, as `DIM_CLIENT_PORT` does for the port. Without it the agent
listens on every interface, as before. In outbound mode the client's target address on the
server has to name that address; the container's health check follows it by itself.

### Dependency updates

- Locked dependencies refreshed to the newest versions their ranges allow
- `dotenv` 17.4.2 → 18.0.10
- `@stefgo/react-ui-components` 4.12.0 → 4.12.1
- `@fastify/static` 10.1.12 → 11.0.0
