# Your dev frontend, marked and easy to leave

## Tess updates

- **Dev frontend badge** A custom frontend shows its checkout and commit in a small badge with a Back to nightly button.
- **Back on nightly automatically** When nightly already contains your dev commit, Tess returns to the bundled frontend with a one-line notice.
- **Verbose server logs** Turn on View → Verbose server logs and restart Tess to get Debug server logs while debugging.

## Using the dev lane

Open **View → Use Custom Frontend…** as before. The badge in the top-right names the checkout (and commit when known) and its **Back to nightly** button does the same as **View → Restore Bundled Frontend**, even if the custom page is blank.

After nightly contains your dev commit, Tess clears the saved frontend and says so in one line. Choosing the same frontend again keeps it for later launches. Verbose server logs apply from the next Tess restart; a `T3CODE_LOG_LEVEL` set at launch still wins.
