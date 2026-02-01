# Backend

## Overview

This is the backend API for the Emraay AWS project, built with Node.js, Express, and MongoDB. It provides RESTful endpoints for the frontend application and admin panel, handling authentication via Firebase and data storage with MongoDB.

## Prerequisites

- Node.js (version 18 or higher recommended)
- MongoDB (Atlas cloud instance or local MongoDB)
- npm or yarn package manager

## Installation

1. Clone the repository.
2. Navigate to the backend directory: `cd backend`
3. Install dependencies:
   ```bash
   npm install
   ```

## Environment Variables

Create a `.env` file in the backend root directory with the following variables (see `.env` for example):

- `PORT`: Server port (default: 3001)
- `MONGODB_URI`: Full MongoDB connection string (e.g., MongoDB Atlas URI)
- `NODE_ENV`: Environment mode (`development` or `production`)
- `ADMIN_PASSWORD`: Password for admin panel access
- `ALLOWED_ORIGINS`: Comma-separated list of allowed CORS origins (e.g., `your-frontend-domain.com,your-admin-domain.com`)
- `FIREBASE_SERVICE_ACCOUNT`: Firebase service account JSON for admin SDK authentication

**Security Note**: Never commit the `.env` file to version control. Use deployment platform secrets/environment variables instead.

## Running the Application

### Local Development

Start the development server with auto-reload:
```bash
npm run dev
```

The server will run on `http://localhost:3001` (or the port specified in `PORT`).

### Production

Build and start for production:
```bash
npm start
```

## API Endpoints

API routes are organized in the `routes/` directory. Main endpoints include:
- Authentication endpoints (via Firebase)
- Data CRUD operations (defined in route files)

Refer to the route files for detailed endpoint documentation.

## Deployment

### Railway Deployment (Recommended)

1. Connect the GitHub repository to Railway.
2. Set the root directory to `backend`.
3. Configure environment variables in Railway dashboard (do not use the `.env` file).
4. Set start command: `npm start` (no build needed for Node.js).
5. Deploy and monitor via Railway dashboard.

### Other Platforms (AWS EC2, Heroku, etc.)

- Ensure Node.js is installed on the server.
- Set environment variables securely (e.g., via AWS Systems Manager or Heroku config vars).
- Install dependencies and start with `npm start`.
- Configure reverse proxy (e.g., Nginx) if needed for SSL and load balancing.
- For EC2, update `ALLOWED_ORIGINS` with your instance's domain/IP.

## Database

- Uses MongoDB with Mongoose ODM.
- Connection handled in `server.js`.
- Models defined in `models/` directory.

### Seeding Data

To populate initial data:
```bash
npm run seed
```

## Testing

No automated tests are currently configured. Run manual tests via API clients like Postman.

## Project Structure

- `server.js`: Main application entry point
- `models/`: Mongoose database schemas
- `routes/`: Express route handlers
- `middleware/`: Custom middleware (CORS, auth, etc.)
- `config/`: Configuration files
- `package.json`: Dependencies and scripts
- `.env`: Environment variables (local only)

## Monitoring and Logging

- Basic logging via console (expand with Winston or similar for production).
- Monitor with Railway's built-in tools or integrate external services (e.g., DataDog, New Relic).

## Troubleshooting

- **CORS Errors**: Check `ALLOWED_ORIGINS` includes your frontend domains.
- **DB Connection Issues**: Verify `MONGODB_URI` and network access.
- **Port Conflicts**: Ensure `PORT` is not in use by other services.

## Contributing

- Follow standard Git workflow: branch, commit, push, PR.
- Update environment variables documentation if adding new ones.
- Test locally before pushing to remotes.
