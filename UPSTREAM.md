# Source provenance

The MIT-licensed Ring API in `src/ring/` is derived from
[dgreif/ring](https://github.com/dgreif/ring), via
[Grudesky/homebridge-ring-onvif](https://github.com/Grudesky/homebridge-ring-onvif)
commit `afb5e4dbb6675fed5deda312de0fa29f8a95b3d9`.
The original copyright and license are preserved in `LICENSE`.

The API source is vendored rather than depending on an unpublished workspace
package or rewriting installed dependencies. It includes the tested API
disconnect/push-receiver fix needed for clean shutdown and the shared-session
work from that fork. This service also immediately closes subscriptions
registered after disconnect, including late push-receiver initialization.
Updating the API is an explicit, tested source update.

The ONVIF/RTSP transport, stream manager and synthetic test helpers are extracted
from the same experimental commit. No Homebridge platform, HomeKit server,
Homebridge configuration or account state is included or used.
