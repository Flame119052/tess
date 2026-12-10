# Tess screen-control tool selection

Checks whether a model selects Tess's real browser tool descriptions and arguments for a targeted find, a snapshot diff, and a normal click. The baseline should lack the first two behaviors; run the same cases before and after changing their descriptions.

Run with a local CLIProxyAPI instance using the owner's Codex subscription:

```sh
cd evals
node tess-screen-control/run.ts --samples 3 --out runs/tess-screen-control
```

The runner reads the local proxy access key without printing it. Each case uses only fictional page and ref data. Compare the same model and samples across runs; this does not exercise a real browser or prove task completion.
