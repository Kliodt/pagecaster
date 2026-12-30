const childProcess = require('node:child_process');

class PageCaster {
  constructor() {
    this.validateEnvironment();
    // Auto-set AUDIO_SOURCE to icecast if ICE_URL is provided and AUDIO_SOURCE isn't explicitly set
    this.audioSource = process.env.AUDIO_SOURCE || (process.env.ICE_URL ? 'icecast' : 'silent');
    this.webUrl = process.env.WEB_URL;
    this.rtmpUrl = process.env.RTMP_URL;
    this.iceUrl = process.env.ICE_URL;
    this.screenWidth = parseInt(process.env.SCREEN_WIDTH) || 854;
    this.screenHeight = parseInt(process.env.SCREEN_HEIGHT) || 480;
    this.ffmpegPreset = process.env.FFMPEG_PRESET || 'veryfast';
    this.framerate = parseInt(process.env.FRAMERATE) || 30;
    
    this.browser = null;
    this.page = null;
    this.ffmpegProcess = null;
    this.restartTimer = null;
    this.retryDelay = 1000;
    this.stopping = false;
  }

  validateEnvironment() {
    const required = ['WEB_URL', 'RTMP_URL'];
    const missing = required.filter(env => !process.env[env]);
    
    if (missing.length > 0) {
      console.error(`Missing required environment variables: ${missing.join(', ')}`);
      process.exit(1);
    }
  }

  async setupBrowser() {
    console.log('Starting Puppeteer browser...');
    
    try {
      const puppeteer = require('puppeteer');
      this.browser = await puppeteer.launch({
        headless: false,  // Use non-headless for X11 display
        ignoreDefaultArgs: ['--enable-automation'],
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--no-first-run',
          `--window-size=${this.screenWidth},${this.screenHeight}`,
          '--window-position=0,0',
          '--autoplay-policy=no-user-gesture-required',
          '--allow-running-insecure-content',
          '--disable-web-security',
          '--kiosk',
          '--disable-translate-trigger',
          
          '--ignore-gpu-blocklist',
          '--use-gl=angle',
          '--use-angle=vulkan',
          '--enable-features=Vulkan,PulseAudio',
          '--disable-vulkan-surface'
        ],
        defaultViewport: null
      });
      console.log('Browser launched successfully');

      this.page = await this.browser.newPage();
      console.log('New page created');
      
      await this.page.setViewport({
        width: this.screenWidth,
        height: this.screenHeight
      });
      console.log('Viewport set');

      console.log(`Navigating to: ${this.webUrl}`);
      await this.page.goto(this.webUrl, { 
        waitUntil: 'domcontentloaded',
        timeout: 60000 
      });
      console.log('Page loaded successfully');

      await new Promise(resolve => setTimeout(resolve, 2000));
      console.log('Browser setup complete');
    } catch (error) {
      console.error('Browser setup failed:', error);
      throw error;
    }
  }

  async setupAudioCapture() {
    console.log(`Setting up audio capture (source: ${this.audioSource})`);
    
    switch (this.audioSource.toLowerCase()) {
      case 'browser':
        return await this.setupWebpageAudio();
      case 'icecast':
        return this.setupIcecastAudio();
      case 'silent':
        return this.setupSilentAudio();
      default:
        console.warn(`Unknown audio source: ${this.audioSource}, falling back to silence`);
        return this.setupSilentAudio();
    }
  }

  async setupWebpageAudio() {
    try {
      await this.page.evaluate(() => {
        const playMedia = () => {
          document.querySelectorAll('audio, video').forEach(element => {
            element.play().catch(() => {});
          });
        };
        playMedia();
        if (document.readyState !== 'complete') {
          window.addEventListener('load', playMedia, { once: true });
        }
      });
    } catch (error) {
      console.warn('Could not start media playback:', error.message);
    }
    return { type: 'stream' };
  }

  setupIcecastAudio() {
    if (this.iceUrl) {
      console.log(`Using Icecast audio from: ${this.iceUrl}`);
      return {
        type: 'url',
        source: this.iceUrl
      };
    } else {
      console.log('No ICE_URL provided, falling back to silent audio');
      return this.setupSilentAudio();
    }
  }

  setupSilentAudio() {
    console.log('Using silent audio track');
    return {
      type: 'silent'
    };
  }

  async startScreencast() {
    console.log('Starting screen capture...');
    
    const audioConfig = await this.setupAudioCapture();
    const ffmpegArgs = this.buildFFmpegArgs(audioConfig);
    
    this.startFFmpeg(ffmpegArgs);
  }

  startFFmpeg(args) {
    if (this.stopping) return;

    console.log('Starting FFmpeg...');
    const startedAt = Date.now();
    const ffmpeg = childProcess.spawn('ffmpeg', args, {
      stdio: ['ignore', 'ignore', 'pipe']
    });
    this.ffmpegProcess = ffmpeg;
    ffmpeg.stderr.on('data', data => console.log(`FFmpeg stderr: ${data}`));

    // A failed spawn also emits close. Schedule retries in one place only.
    ffmpeg.on('error', error => console.error('FFmpeg process error:', error));
    ffmpeg.once('close', (code, signal) => {
      this.ffmpegProcess = null;
      if (this.stopping) return;

      if (Date.now() - startedAt >= 60000) this.retryDelay = 1000;
      const delay = this.retryDelay;
      this.retryDelay = Math.min(delay * 2, 30000);
      console.warn(`FFmpeg exited (${signal || code}). Restarting in ${delay / 1000}s`);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        this.startFFmpeg(args);
      }, delay);
    });
  }

  buildFFmpegArgs(audioConfig) {
    // Use X11 capture for better performance
    const baseArgs = [
      '-y',
      '-f', 'x11grab',
      '-r', this.framerate.toString(),  // Input framerate
      '-s', `${this.screenWidth}x${this.screenHeight}`,
      '-draw_mouse', '0',
      '-i', ':99.0'
    ];

    const audioArgs = [];
    switch (audioConfig.type) {
      case 'url':
        audioArgs.push('-i', audioConfig.source);
        break;
      case 'stream':
        // Use PulseAudio to capture from our virtual audio device
        audioArgs.push('-f', 'pulse', '-i', 'virtual-audio.monitor');
        break;
      case 'silent':
        audioArgs.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
        break;
    }

    // todo: make this env variables e.g '-maxrate', process.env.FFMPEG_MAXRATE || '6000k',
    const outputArgs = [
      '-c:v', 'libx264',
      '-preset', this.ffmpegPreset,
      '-tune', 'zerolatency',
      '-crf', '18',
      '-maxrate', '6000k',
      '-bufsize', '12000k',
      '-pix_fmt', 'yuv420p',
      '-r', this.framerate.toString(),  // Output framerate
      '-vsync', 'cfr',  // Constant frame rate
      '-c:a', 'aac',
      '-b:a', '128k',
      '-ac', '2',
      '-f', 'flv',
      this.rtmpUrl
    ];

    return [...baseArgs, ...audioArgs, ...outputArgs];
  }

  async cleanup() {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    console.log('Cleaning up resources...');

    if (this.ffmpegProcess && !this.ffmpegProcess.killed) {
      this.ffmpegProcess.kill('SIGTERM');
    }
    
    if (this.page) {
      await this.page.close();
    }
    
    if (this.browser) {
      await this.browser.close();
    }
  }

  async start() {
    try {
      console.log('Starting PageCaster...');
      console.log(`Audio source: ${this.audioSource}`);
      console.log(`Web URL: ${this.webUrl}`);
      console.log(`Screen size: ${this.screenWidth}x${this.screenHeight}`);
      console.log(`Framerate: ${this.framerate}fps`);
      
      await this.setupBrowser();
      await this.startScreencast();
      
    } catch (error) {
      console.error('Error starting PageCaster:', error);
      await this.cleanup();
      process.exit(1);
    }
  }
}

module.exports = PageCaster;

if (require.main === module) {
  const pageCaster = new PageCaster();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
      if (pageCaster.stopping) return;
      console.log(`Received ${signal}, shutting down gracefully...`);
      await pageCaster.cleanup();
      process.exit(0);
    });
  }
  pageCaster.start();
}
