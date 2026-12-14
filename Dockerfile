FROM node:26-alpine

WORKDIR /app

RUN apk add --no-cache \
    openssl \
    ca-certificates \
    openssh \
    curl \
    jq \
    vim \
    wget \
    nginx \
    && mkdir -p /run/sshd /run/nginx \
    && ssh-keygen -A \
    && sed -i 's/^#PermitRootLogin prohibit-password/PermitRootLogin yes/' /etc/ssh/sshd_config \
    && sed -i 's/^#PasswordAuthentication yes/PasswordAuthentication yes/' /etc/ssh/sshd_config

COPY . .

RUN if [ -f yarn.lock ]; then \
        yarn install --frozen-lockfile; \
    elif [ -f package-lock.json ]; then \
        npm ci; \
    else \
        npm install; \
    fi

ENV NODE_ENV=production PORT=8080

EXPOSE 8080

CMD ["npm", "start"]
