// OS-selected ephemeral ports can fall into Fetch's forbidden port list.
// Use the dynamic/private range and retry collisions, without weakening Fetch.
export async function listenForTest(server) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      await new Promise((resolve, reject) => {
        const failed = error => { server.off('listening', ready); reject(error) }
        const ready = () => { server.off('error', failed); resolve() }
        server.once('error', failed)
        server.once('listening', ready)
        server.listen(49152 + Math.floor(Math.random() * 16384), '127.0.0.1')
      })
      return
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error
    }
  }
  throw new Error('could not allocate a loopback test port')
}
