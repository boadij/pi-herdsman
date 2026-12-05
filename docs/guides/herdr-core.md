# Experimental Herdr Core

On macOS with Pi 1.8.0, Core 0.1.23 and Herdr App 0.1.20, open a shell in the
App and run this from the trusted Herdsman development checkout:

```sh
npm run build
pi -ne -e .
```

The development build requires Rust and pins an immutable bundle and native
helper. Keep that generation while the Lead or its Agents may still use it.
Ordinary admission uses the current Pi profile and requires a fresh, persistent
Pi session. The normal shared Lead menu and status widget are available.
Portable packaging and legacy Herdr do not require Rust.

Core uses native App layout. The verified Core/App pair has no supported API to
place an existing verified terminal in an exact destination; tab, subtree and
split placement are unavailable under Core. Refusal leaves placement settings
unchanged and does not dispatch an Agent. Legacy placement is unchanged.

Core supports ordinary Lead delegation with natural exit verified before result
delivery. It does not support Manager, Chief, assigned Leads, recovery, forced
termination, or destructive terminal cleanup. Settlement evidence is retained.
Normal-profile delegation was exercised; Scout inspector and Generalist CPA
extension registration were not verified. Do not infer registration from a
managed startup record or from the absence of a filtered tool.

See the [isolated simulated smoke](../../scripts/core-app-smoke.md) for
launch-through-settlement verification without real-model inference.
