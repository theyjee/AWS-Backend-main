# Use a Node.js base image
FROM node:18-alpine

# Create app directory
WORKDIR /app

# Copy package files first (for caching)
COPY package*.json ./

# Install dependencies
RUN npm install --production

# Copy rest of the source code
COPY . .

# Expose backend port
EXPOSE 3001

# Start the backend server
CMD ["npm", "start"]
