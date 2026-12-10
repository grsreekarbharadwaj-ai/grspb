# FindIt AI

A full-stack lost-and-found platform with weighted matching, private ownership verification, notifications, recovery tracking, and separate user/admin experiences.

## Stack

- React 19 + Vite
- Express 5 + SQLite (`better-sqlite3`)
- JWT, bcrypt, Zod, Multer, Helmet, and rate limiting
- Weighted deterministic matching with demo fallback
- Gemini-ready mode via `GEMINI_API_KEY`

## Run locally

```powershell
cd findit-ai
npm.cmd install --prefix backend
npm.cmd install --prefix frontend
npm.cmd start --prefix backend
npm.cmd run dev --prefix frontend
```

Open `http://localhost:5173`. The API runs at `http://localhost:4000`.

For production, run `npm start` from the project root. It builds the React app and starts the Express server on `PORT`, serving the UI and API from one origin.

## Public deployment

- Docker: `docker build -t findit-ai .` then `docker run -p 4000:4000 -e JWT_SECRET=replace-me findit-ai`
- Render: use the included `render.yaml`
- LAN: open `http://10.20.16.228:4000` from devices on the same network

Set `JWT_SECRET` in production and set `GEMINI_API_KEY` when Gemini credentials are available.

## Demo administrator

- Email: `admin@findit.ai`
- Password: `Admin123!`

Create a normal account for end-user flows. Public registration cannot select the administrator role.

## Matching mode

Without `GEMINI_API_KEY`, the API uses a deterministic weighted matcher and explicitly reports `deterministic-demo` at `/api/health`. Set `GEMINI_API_KEY` in `.env` for Gemini configuration. Gemini cannot establish ownership; verification and handover remain admin-controlled.

## Security notes

- Private verification answers are stored separately and removed from public item responses.
- Passwords are hashed with bcrypt.
- API routes use JWT and role checks.
- Uploaded image types and sizes are restricted.
