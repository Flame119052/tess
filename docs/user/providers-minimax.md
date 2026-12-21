# MiniMax Code

Add **MiniMax Code** under **Settings → Providers** on the machine where you want to work. Use the region you signed up in. If you use the linked-machine installer, sign in on each destination. Tess keeps these sign-ins on their own machines.

Choose the billing source that mcode uses, then refresh the provider. Tess checks this choice before sending chat prompts. A subscription may use purchased credits after the plan allowance runs out. Grant usage access to read local token history. Remaining allowances appear only when mcode reports them.

Choose a model in chat. Effort, context size, slash commands and skills depend on what the installed version advertises for the session. Type `/` to see commands.

## Use MiniMax Advisor

In desktop or web chat on a Mac or Linux project host, choose **Advisor** beside the model. Choose a second model, review the command and select **Run in new terminal**. Advisor starts off in this dialog. You can also choose lightweight mode, programmatic tool calling or the plugin manager.

This opens a separate MiniMax session in the project using the terminal's account, permissions and billing. It does not send your chat or draft. Check the account before prompting. Choosing a second model enables MiniMax's Advisor switch and can use extra credits. In the terminal use `/advisor` for effort, `/advisor off` to disable it, `/usage` for usage, and `/help` for other controls. Close the terminal to end that session.

The terminal shortcut requires provider management and terminal access. It is hidden for custom executables and account environments. A MiniMax version that explicitly offers Advisor in its chat connection can also show an in-chat option.
