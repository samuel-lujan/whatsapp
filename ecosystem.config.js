module.exports = {
  apps: [
    {
      name: 'whatsapp-develop',
      script: 'bash',
      // `exec` até o Node: o pm2 mede a memória do processo que ele mesmo abriu. Com `npm start` ele
      // media o npm, e o max_memory_restart nunca disparava.
      // O Node 24 é só deste serviço; se a pasta não existir, vale o Node do PATH.
      args: '-c "export PATH=/root/.nvm/versions/node/v24.23.0/bin:$PATH; exec nice -n 5 node --import tsx ./app/index.ts"',

      env: {
        PORT: 8081,
        NODE_ENV: 'production',
        // Fica acima do max_memory_restart: quem age primeiro é o restart controlado do pm2. O
        // heap é só a última barreira, porque estourá-lo aborta o processo sem encerrar nada.
        NODE_OPTIONS: '--max-old-space-size=2048'
      },

      instances: 1,
      exec_mode: 'fork',

      autorestart: true,
      watch: false,

      max_memory_restart: '1500M',

      min_uptime: '120s',
      max_restarts: 10,
      restart_delay: 15000,
      kill_timeout: 35000,

      error_file: '/var/log/pm2-whatsapp-develop-error.log',
      out_file: '/var/log/pm2-whatsapp-develop-out.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss'
    }
  ]
}
