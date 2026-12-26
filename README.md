# Kanbot V1

## Project Overview

Kanbot is a project and task management app for individuals and small teams. Plan work in a backlog, run sprints on a four-column board, and use an AI assistant to draft tasks, plan sprints, and summarize progress.

[Open Kanbot](https://kanbot-five.vercel.app) · [API health](https://kanbot-m7cu.onrender.com/api/health)

## Features

- Email OTP registration, sign-in, and account settings.
- Owned and shared projects, member invitations, and role-based permissions.
- Backlog, task assignment, sprint planning and history, and drag-and-drop boards.
- In-app notifications and configurable email notifications.
- AI chat, task suggestions, sprint planning, and sprint summaries.
- Responsive layouts with light and dark themes.

## Tech Stack

| Area | Technologies |
|---|---|
| Frontend | React, TypeScript, Vite, Tailwind CSS, TanStack Query, Zustand, dnd-kit |
| Backend | Node.js, Express 5, TypeScript, Zod |
| Storage | PostgreSQL with `pg` in Production, JSON as a local option |
| Integrations | EmailJS and Google Gemini via an OpenAI-compatible API |

## Project Structure

| Directory | Contents |
|---|---|
| [`client/`](client/) | React frontend, feature modules, and frontend tests |
| [`server/`](server/) | Express API, storage adapters, PostgreSQL migrations, and backend tests |
| [`docs/`](docs/) | V1 technical documentation and operations guide |

## Getting Started

Install Node.js and npm, then follow the [local setup](docs/KANBOT_V1_OPERATIONS_GUIDE.md#2-run-locally) to prepare an isolated data source and configure both apps. Once configured, run `npm.cmd run dev` in `server/` and `client/` in separate PowerShell terminals. On macOS or Linux, use `npm run dev`. The [build and test commands](docs/KANBOT_V1_OPERATIONS_GUIDE.md#4-build-and-test) are in the same guide.

Production demo data is added manually by an authorized operator to an existing private account with verified email. Follow the [Production Demo Seed procedure](server/src/db/postgres/production-runbook.md#5-private-demo-seed-and-final-smoke). Build and startup do not run the seed or migrations.

## Documentation

- [Kanbot V1 Final Technical Documentation](docs/KANBOT_V1_FINAL_DOCUMENTATION.md) — architecture, API, database, security, and validation results.
- [Kanbot V1 Operations Guide](docs/KANBOT_V1_OPERATIONS_GUIDE.md) — local setup, tests, deployment, backup, and recovery.

## Deployment

The [frontend](https://kanbot-five.vercel.app) runs on Vercel, the [API](https://kanbot-m7cu.onrender.com/api) runs on Render, and Production data is stored in Neon PostgreSQL. See the [deployment procedure](docs/KANBOT_V1_OPERATIONS_GUIDE.md#6-deployment) for configuration and release checks.
