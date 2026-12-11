import type { Server as NetServer } from 'node:net'

export function isLocalPortUnavailableError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EACCES' || code === 'EADDRINUSE'
}

export function listenLoopback(server: NetServer, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    const onError = (error: unknown) => {
      server.off('listening', onListening)
      reject(error)
    }
    server.once('listening', onListening)
    server.once('error', onError)
    server.listen(port, '127.0.0.1')
  })
}
