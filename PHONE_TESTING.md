# Testing Umurongo on a phone

The laptop runs Umurongo; phones on the **same Wi-Fi** open it in their browser. Invented data only.

## 1. Start it on the laptop

1. Connect the laptop and the phone to the same Wi-Fi (or turn on the phone's hotspot and connect the laptop to it).
2. In the project folder run:

   ```
   npm run dev:lan
   ```

3. Copy the address it prints, for example `http://192.168.1.20:5173`. It changes when the Wi-Fi changes: start
   `dev:lan` again and print the posters again.

## 2. Allow it through Windows Firewall (first time only)

- If Windows asks about **Node.js**, tick **Private networks** and choose **Allow access**.
- If the phone still cannot open the page: Settings > Network & internet > Wi-Fi > your network > choose **Private network**.
- Some hospital and guest Wi-Fi networks block phones from reaching laptops. Use a phone hotspot then.

## 3. Open it on the phone

| What | Address (use your own number from step 1) |
| --- | --- |
| Patient check-in at the hospital | `http://192.168.1.20:5173/c/201` |
| Patient check-in at the health centre | `http://192.168.1.20:5173/c/101` |
| Basic phone (simulated USSD) | `http://192.168.1.20:5173/dev/ussd` |
| Staff | `http://192.168.1.20:5173/staff` |
| Waiting-room TV | `http://192.168.1.20:5173/tv` |

Or scan the poster: sign in on the laptop as a facility admin, open **Check-in poster** (`/admin/posters`), and
point the phone camera at the QR code on the screen or on paper.

## 4. Check that it is really live

1. Phone: check in from the QR code and keep the page with your number open.
2. Laptop: sign in as reception. The new patient appears by itself.
3. Laptop: call the patient. The phone changes by itself, without refreshing.

Sound on the phone: tap the sound button on the page once (phones block sound until you tap).

## If something does not work

| Problem | Try |
| --- | --- |
| The page does not open on the phone | Same Wi-Fi? Firewall (step 2)? Open `http://<laptop address>:4000/api/health` on the phone: it must say `"ok":true` |
| The QR code opens `localhost` | You started `npm run dev`. Stop it and use `npm run dev:lan`, then reload the poster page |
| "Reconnecting..." stays on the page | The laptop went to sleep or changed Wi-Fi. Start `dev:lan` again |
| Wrong address is printed | Set it yourself: PowerShell `$env:LAN_IP="192.168.1.20"; npm run dev:lan` |
