# Security notes for HTPerformance

## 1. Stop git from tracking the .env file

The .env file is currently tracked by git (it is in the history). Run these in
your own terminal, from the project folder (C:\Users\hockt\Desktop\HTP app):

```
git rm --cached .env
git commit -m "Stop tracking .env"
```

`git rm --cached` removes the file from git only. Your real .env file stays on
your computer, untouched.

Then confirm `.gitignore` lists `.env`. It already does (line 6 is `.env`, line 7
is `.env.local`). You can double check with:

```
git check-ignore -v .env
```

If it prints a line mentioning .gitignore, you are good.

## 2. Do you need to change (rotate) the keys?

Mostly no. Firebase "client" keys (the apiKey, project id and so on) are meant
to ship inside the app. They are not passwords. Your data is protected by the
Firestore security rules, not by hiding those keys.

What IS exposed in the git history: the admin email address (coach.hockt@gmail.com).
That is not a password, but it tells people which account is the trainer account.
Rotating keys will not remove it from history. The practical protection is a
strong password plus turning on two-step verification for that account.

If you ever add a real secret (a server key, a payment secret, a private token),
that one must be rotated immediately and never put in the app or in git.

## 3. Rules change (firestore.rules)

After the new rules are approved, publish them in the Firebase console
(Firestore > Rules) or with `firebase deploy --only firestore:rules`. The
Apple/Google sign-in will not be able to create accounts until the rules are
published.
