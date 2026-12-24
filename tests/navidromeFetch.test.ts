import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fetchText } from '../src/lib/navidromeApi.ts'

let respond: (res: ServerResponse) => void = () => {}
const server = createServer((_req, res) => respond(res))
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
after(() => {
  server.closeAllConnections()
  server.close()
})

test('a server that never answers times out with a readable message', async () => {
  respond = () => {}
  await assert.rejects(fetchText(url, 50), /did not respond in time/)
})

test('a server that stalls after its headers times out too', async () => {
  respond = (res) => { res.writeHead(200); res.write('{"half":') }
  await assert.rejects(fetchText(url, 50), /did not respond in time/)
})

test('a slow answer that keeps arriving is read to the end, across split characters', async () => {
  const bytes = Buffer.from('ツユ — été')
  respond = (res) => {
    res.writeHead(200)
    let i = 0
    const timer = setInterval(() => {
      if (i < bytes.length) res.write(bytes.subarray(i, ++i))
      else { clearInterval(timer); res.end() }
    }, 25)
  }
  // Longer in total than the limit, never silent for as long as the limit.
  const { res, text } = await fetchText(url, 300)
  assert.equal(res.status, 200)
  assert.equal(text, 'ツユ — été')
})
