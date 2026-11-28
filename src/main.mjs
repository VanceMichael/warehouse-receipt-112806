import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import { createApi, createPartnerClient } from './server.mjs'
import { Auth } from './http.mjs'
import { WarehouseService } from './service.mjs'

export async function start({ port = 0, host = '127.0.0.1', auth, service, partner } = {}) {
  const instance = service ?? new WarehouseService()
  const server = createApi({
    service: instance,
    auth: auth ?? Auth.fromEnv(),
    partner: partner ?? createPartnerClient(process.env.PARTNER_URL ?? 'http://127.0.0.1:4100'),
  })
  server.listen(port, host)
  await once(server, 'listening')
  return { server, service: instance, url: 'http://' + host + ':' + server.address().port }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 4200)
  const { server, url } = await start({ port })
  console.log('仓单服务监听 ' + url)
  const shutdown = () => server.close(() => process.exit(0))
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
