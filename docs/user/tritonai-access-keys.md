# TritonAI access keys

Open **Settings → Providers** and select **On-prem models** or **Cloud models**.
The **Access key** status shows the last four characters of its configured key as
**Ends in abcd**, so you can identify it without revealing the full key.

Select **Add key** for a new connection or **Change key** to replace an existing key.
Enter the key and choose **Check access & save**.
After access is verified, the local runtime restarts. Settings shows
**Updating access and reconnecting…** during this expected interruption, then returns
automatically with the new suffix. If reconnection takes too long, Settings confirms
your access settings were saved and continues trying to connect.
Reopen Providers to confirm the key loaded by the runtime. Changing one
connection keeps the other connection’s key. Removing a key clears its suffix.
