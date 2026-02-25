module.exports = {
  apps: [{
    name: 'support-bot',
    script: 'src/server.js',
    env_file: '.env',
    watch: false,
    autorestart: true,
    max_restarts: 10,
    restart_delay: 5000,
  }]
};
