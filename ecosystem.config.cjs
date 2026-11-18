// pm2 start ecosystem.config.cjs — Remote Timer на 127.0.0.1:8140 (nginx: timer.dejaswyf.com)
module.exports = {
  apps: [
    {
      name: 'remote-timer',
      script: 'server.mjs',
      cwd: __dirname,
      env: { PORT: '8140', HOST: '127.0.0.1', NODE_ENV: 'production' },
      max_memory_restart: '200M',
    },
  ],
}
