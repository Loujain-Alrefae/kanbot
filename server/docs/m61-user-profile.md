# M6.1 User Profile API

Use an authenticated Bearer token. The subject comes from the authenticated session for each endpoint. The existing `GET /api/auth/me` and login response retain their original shapes. Profile details are private to the account, while the updated display name appears in existing member views.

## Read and update profile

`GET /api/me/profile` returns HTTP 200.

```json
{
  "profile": {
    "id": "sample-user-id",
    "name": "Mona Ahmad",
    "email": "mona@example.test",
    "createdAt": "2026-03-01T10:00:00.000Z",
    "jobTitle": null,
    "bio": null,
    "emailVerified": false
  }
}
```

`PATCH /api/me/profile` accepts a nonempty object containing only editable fields. It returns HTTP 200 with the same profile shape and the updated values.

```json
{
  "name": "Mona Ahmad",
  "jobTitle": "Project Coordinator",
  "bio": "I coordinate local delivery."
}
```

`name` is trimmed and must contain 1–80 characters. `jobTitle` and `bio` are trimmed and limited to 100 and 1000 characters. Use `null` or an empty string after trimming to clear an optional field. An omitted field retains its value. Unknown or invalid fields return HTTP 400. The email, verification status, ID and creation date are read-only.

## Change password

`POST /api/me/change-password` accepts only these fields.

```json
{
  "currentPassword": "synthetic-old-password",
  "newPassword": "synthetic-new-password"
}
```

Success returns HTTP 204 with an empty body. Sign in again using `POST /api/auth/login`. The current password is checked with the established scrypt implementation. The replacement uses the existing 8–200-character password policy. Wrong current credentials return HTTP 403. An invalid payload returns HTTP 400. Absent or stale authorization returns HTTP 401. The endpoint permits five authenticated attempts per account per 15 minutes per running backend process and then returns HTTP 429. Passwords and session versions are excluded from profile responses and team views.

The password hash and session version change in one transaction. Each protected request checks the current version. Previously issued JWTs without the version claim work at version zero. After a successful password change, all previous JWTs for that account fail on protected requests. Work already authorized and in flight may finish. An unknown transaction outcome returns the existing storage error and the store fences subsequent writes. Reconcile before retrying.

In M6.2, fetch the profile after sign-in, save only the editable fields, and refresh existing identity and team queries after a name change. On a successful password change, clear the session and direct the user to sign in again. Initials and avatar color can be derived on the client from the name and ID.

## PostgreSQL rollout

The local 007 profile remains available with `USER_PROFILE` unset or false. After separate approval, stop writers, verify the approved target, backup, database marker and exact 001–007 history. Use the existing maintenance approach with an advisory lock and a transaction to apply `008_user_profile.sql` as migrator and record its normalized SHA-256 in `schema_migrations`. Use `grantUserProfilePrivileges` to grant effective UPDATE only on `name`, `job_title`, `bio`, `password_hash` and `session_version` to the actual app login. Keep prior grants. Verify existing record fingerprints, the new defaults, column grants, and history before commit. If COMMIT is uncertain, keep writers stopped and inspect state through a separate verified connection before deciding whether to retry.

Use `USER_PROFILE=true` with the existing PostgreSQL OTP and team settings after confirmed COMMIT. Local PostgreSQL requires `EMAIL_PROVIDER=mock`. Readiness requires the exact 008 profile and rejects missing or excess grants. Verify using the actual app login before opening the backend. A restore to a snapshot taken before a password change can restore its earlier version. Invalidate affected sessions as part of any separately approved restoration procedure. Historical 001–007 migration files and the daily launcher are preserved.
