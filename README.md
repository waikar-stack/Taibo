# League Table

Score each match day, and the app ranks players automatically (top score earns as many points as there are players, the lowest earns 1) and builds the league table. Everything is saved online in Firebase, and people sign in with Google.

## What it does
- Sign in with Google. Anyone with a Google account can sign in and view all leagues.
- Create leagues with players, match days (name and date) and scores, saved online and synced live across devices.
- Add, edit or delete match days. Edit a match day’s name, date and every player’s score in one form.
- Table view for any point in the season (“Show table after M3”), with movement arrows and last-5 form.
- Form view: points earned, match day rank, or table position after each match day.
- Score sheet for fast entry, or paste a range straight from Excel.
- The league owner can add editors by Google email. Others can view only.
- Download the table as CSV and back up or restore a league as JSON.

## Files
| File | Purpose |
|---|---|
| `index.html` | Page layout and styles |
| `app.js` | App logic, Google sign-in, database sync |
| `firebase-config.js` | **Your** Firebase project settings (you fill this in) |
| `firestore.rules` | Database security rules |
| `firebase.json`, `.firebaserc` | Firebase Hosting and rules deployment |

## 1. Set up Firebase (one time)
1. Go to https://console.firebase.google.com and create a project.
2. **Add a web app**: Project settings → General → Your apps → `</>` icon. Copy the `firebaseConfig` values into `firebase-config.js`.
3. **Turn on Google sign-in**: Build → Authentication → Get started → Sign-in method → Google → Enable → Save.
4. **Create the database**: Build → Firestore Database → Create database (production mode, choose a region close to you, e.g. `europe-west` or `us-central`).
5. **Publish the security rules**: Firestore Database → Rules, paste the contents of `firestore.rules`, and click Publish. (Or deploy them with the CLI in step 3 below.)

The `apiKey` in `firebase-config.js` is not a secret. It’s safe in a public GitHub repo, because access is controlled by the security rules.

## 2. Host on GitHub Pages
1. Create a repository and upload all the files.
2. Settings → Pages → Deploy from a branch → `main`, `/ (root)` → Save.
3. In Firebase: Authentication → Settings → **Authorized domains** → Add domain → `your-username.github.io`.
4. Open `https://your-username.github.io/your-repo/`.

## 3. Host on Firebase Hosting
1. Put your project ID in `.firebaserc`.
2. From this folder run:
   ```
   npm install -g firebase-tools
   firebase login
   firebase deploy
   ```
   This deploys both the site and the Firestore rules.
3. Open `https://your-project-id.web.app` (already an authorized domain).

## Moving from the browser-only version
If you used the earlier version, open the new one in the same browser and sign in. Go to Settings → “Bring in leagues saved in this browser” to copy them online.

## Notes
- Sharing a league: copy the page address while viewing it (it ends in `#` plus the league ID). Anyone who signs in can open it.
- Firebase’s free Spark plan is plenty for this app.
