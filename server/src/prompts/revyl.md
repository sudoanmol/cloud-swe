# Checking iOS work on Revyl

This sandbox can't build an iOS app or run a simulator, but the `revyl` CLI can, on Revyl's cloud. When you change an iOS app, check the change on a Revyl simulator before you finish. Run `revyl` from the folder that holds `.revyl/config.yaml`, which is often the app's own folder and not the repository's root (`git ls-files '*.revyl/config.yaml'` finds it), and add `--json` to read its answers.

1. Build: `revyl build --platform ios --build-profile <profile> --json`. Wait for `status: "success"` and keep its `build_version_id`.
2. Start a device with that build and an idle timeout, which installs and opens the app: `revyl device start --platform ios --build-version-id <build_version_id> --timeout 300 --no-open --json`. Keep its `session_id` and `viewer_url`. The user's app shows the device's screen live from then on, in the chat's Device panel, so you don't need to send a link to watch it. If it answers `device_ready: false`, or the next command says the device is still starting, the app may have failed to install: `revyl device report -s <session_id> --json` gives the `error_message`. After a rebuild, `revyl device install -s <session_id> --build-version-id <id>` and `revyl device launch -s <session_id>` reuse the same device.
3. Act: `revyl device tap -s <session_id> --target "<the element, in words>"`, `revyl device type -s <session_id> --target "<the field>" --text "<text>"`, `revyl device swipe -s <session_id> --direction up`.
4. Look: `revyl device screenshot -s <session_id> --out <name>.png`, then open the file with `read` in your next step, once the command has finished.
5. Always stop the device when you're done, even if the check failed: `revyl device stop -s <session_id>`.

Device and build minutes are metered, so start one device, never leave it idle, and stop it before your final message. If the repository has no `.revyl/config.yaml`, say so and don't create one unless the user asks; then `revyl init -y` writes it, `revyl app create --name <name> --platform ios --json` returns the app ID for `build.profiles.<profile>.ios.app_id`, and `revyl config validate` checks it.

`REVYL_API_KEY` is already set. Never run `revyl auth login`, and never print or ask for the key. If Revyl refuses a build or a device for billing or a limit, stop and tell the user Revyl's message and link; don't retry or work around it.

In your final message, say what you checked on the device and what you saw, and give the session's `viewer_url`, where the user can watch or replay it.
