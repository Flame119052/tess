# Maintenance, power, and diagnostics

Use the maintenance settings to manage background checks and sleep, or open diagnostics to inspect the host and its trace files.

## Background activity and power

Choose an environment under **Settings → Maintenance**.

- **Background activity**: Choose **Balanced**, **Performance**, or **Battery saver**—or expand **Advanced** to customize pausing on host lock / low-power / battery, **Git fetch interval**, and provider health check intervals.
- **Keep awake while agents work**: Prevents the host OS from sleeping while an agent turn is running, or while a pull request watch waits on running checks to resume its thread.
- **Continue threads after restarts**: Automatically resumes supported active threads after an update, crash, or reboot ([details](./updating.md#continue-threads-after-restarts)).
- **Provider update checks**: Enables checking for newer provider CLIs and updated model catalogs.
- **Artifacts and logs / Delete now**: Manage disk cleanup ([Storage cleanup](./project-settings.md#storage-cleanup)) and database compaction ([Reclaim database space](./background-service.md#reclaim-database-space)).

## Diagnostics view

Select a host in **Settings → Maintenance → Diagnostics** to inspect its current state.

- Live server logs and recent failures
- Trace spans and CPU/memory resource history
- Running child processes (with controls to signal or stop them)
- HTTP settings for [OpenTelemetry export](#export-diagnostics-to-your-own-opentelemetry-receiver)

Use **Settings → Diagnostics** on mobile to see startup crash reports from the last seven days.

## Export diagnostics to your own OpenTelemetry receiver

Enter your receiver's OTLP HTTP endpoints in **Diagnostics**. For example, use `http://localhost:4318/v1/traces`. Test the connection, save, and restart the server. Tess exports to the receiver you supply.

A configured `T3CODE_OTLP_*_URL` or standard `OTEL_EXPORTER_OTLP_*` endpoint takes precedence over saved settings. Use the headers and protocol variables for the endpoint family you configure. [Endpoint precedence](../operations/04_observability.md)

## Inspect local trace files (`tess trace`)

Run a summary on the host to see latency, rates, interrupts, and failures in rotated trace files.

```sh
tess trace summary                    # Top 25 busiest spans
tess trace summary --since 30m        # Spans ended in the last 30 minutes
tess trace summary --since 2h --limit 50
```

For a custom data directory, pass `--base-dir <path>` or set `T3CODE_HOME`.
