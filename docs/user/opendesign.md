# OpenDesign

OpenDesign Cloud supplies the model and bills your OpenDesign workspace. OpenCode runs the agent in your Tess project.

1. Install [OpenCode](https://opencode.ai) on the machine that will run your threads.
2. Create an API key in **OpenDesign Cloud → API keys**. [OpenDesign Cloud setup](https://open-design.ai/help/cloud-api/)
3. In Tess on web or desktop, go to **Settings → Providers**, select that machine, and choose **Add provider → OpenDesign**. Paste the key into **API key** and enable the instance.
4. Start a thread and choose an **OpenDesign** model. On mobile, connect to the same machine and select the model in the new thread picker.

If the gateway catalog is unavailable, copy a model ID from your OpenDesign Cloud workspace into **Model ID** on the provider card. Use the exact ID shown in OpenDesign. To reload the gateway catalog, turn the provider off and back on when its threads are idle.

Each OpenDesign instance runs a Tess-managed OpenCode server with its own configuration and session data. To stop using it, disable the instance, clear the saved key, and revoke it in OpenDesign Cloud.
