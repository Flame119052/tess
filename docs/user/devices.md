# Devices

Open a project thread and choose **Device** in the right panel. Select a running device or start a stopped one. Closing the panel ends its stream. Power off the device from the toolbar if you want to stop it.

## Prepare the host

- **iOS Simulator.** Install Xcode on the Mac that runs the simulator.
- **Android Emulator.** Install the Android SDK tools and emulator, create a virtual device, and make an ffmpeg build with `libx264` available to the server.
- **Physical Android.** Install SDK Platform-Tools and enable USB debugging or pair the device with wireless debugging.

Restart the server after changing its SDK or executable paths. To use a different machine for devices, add **Machine over SSH** under **Settings → Devices → Add source** and test the connection. The device sees its own machine's `localhost`.

## Share a device with an agent

Enable **Settings → Devices → Agents can use devices**, then restart the agent session. Open the device from the thread to watch the agent's work. For remote live video, use HTTPS or a `localhost` connection. [Remote access](./remote-access.md)
