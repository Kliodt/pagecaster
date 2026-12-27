FROM node:24-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    vim \
    chromium \
    xvfb \
    ffmpeg \
    bash \
    udev \
    fonts-freefont-ttf \
    ca-certificates \
    pulseaudio \
    pulseaudio-utils \
    alsa-utils \
    libasound2-plugins \
    dbus \
    vulkan-tools \
    libvulkan1 \
    libgl1 \
    libegl1 \
    libglx0 \
    libx11-6 \
    libxext6 \
    libglvnd0 \
    && rm -rf /var/lib/apt/lists/*

ENV PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    PULSE_SERVER=unix:/tmp/pulse-socket

# Create audio configuration
RUN echo "pcm.!default { type pulse }" > /etc/asound.conf && \
    echo "ctl.!default { type pulse }" >> /etc/asound.conf

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY src/ ./src/
COPY entrypoint.sh .

RUN chmod +x entrypoint.sh

CMD ["bash", "entrypoint.sh"]
