# Maintenance, power, and diagnostics

In **Settings → Maintenance**, select the host whose settings you want to change. Choose a background activity profile to adjust how often Tess checks Git and providers. Enable **Keep awake while agents work** if the host should stay awake for active turns. For cleanup and restart behavior, see [Storage cleanup](./project-settings.md#storage-cleanup) and [Continue threads after restarts](./updating.md#continue-threads-after-restarts).

## Inspect a host

Open **Settings → Maintenance → Diagnostics** and select an environment to check its logs, trace spans, resource usage, and child processes. On mobile, **Settings → Diagnostics** can show recent startup crash reports.

## Export diagnostics to your own OpenTelemetry receiver

In **Diagnostics**, enter the OTLP HTTP endpoint for your receiver, such as `http://localhost:4318/v1/traces`. Use **Test** to check the endpoint, save the settings, and restart the server. The export goes to the receiver you configure.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` endpoint variables override saved settings. Use the header and protocol variables that match your endpoint configuration. [Endpoint precedence](../operations/04_observability.md)

## Inspect local trace files

Run `tess trace summary --since 30m` on the host to summarize recent spans. Pass `--base-dir <path>` or set `T3CODE_HOME` if the server uses a custom data directory.
