# League Table

A one-page app for running a league. Enter players and their score for each match day; the app ranks every match day automatically (top score gets as many points as there are players, the lowest gets 1) and builds the standings table.

## Features
- Several leagues, each with its own name, players and match days (with dates)
- Automatic match day points and standings (points, then wins, then total score)
- Movement arrows and last-5 form
- Paste a range straight from Excel
- Rules: points based on players who played, or on all players; ties get the higher points or the average
- Download the table as CSV, back up and restore everything as JSON
- Data is saved in the browser (localStorage)

## Host on GitHub Pages
1. Create a new repository on GitHub and upload `index.html` (and the other files).
2. Go to **Settings > Pages**, choose **Deploy from a branch**, branch `main`, folder `/ (root)`, and save.
3. After a minute the app is live at `https://<your-username>.github.io/<repo-name>/`.

## Host on Firebase Hosting
1. Create a project at https://console.firebase.google.com.
2. Put your project ID in `.firebaserc` (replace `your-firebase-project-id`).
3. Install the tools and deploy from this folder:
   ```
   npm install -g firebase-tools
   firebase login
   firebase deploy --only hosting
   ```
4. The app is live at `https://<project-id>.web.app`.

## Note on data
Scores are stored in each visitor's own browser. To move data between devices, use **Download backup** and **Restore backup**. Shared online data (everyone sees the same table) would need Firebase Firestore added.
