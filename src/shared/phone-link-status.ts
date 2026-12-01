/** What Settings → Phone shows about Capri Link (the phone pairing server) */
export interface PhoneLinkDevice {
  id: string
  name: string
  platform: string
  pairedAt: number
  lastSeen: number
  online: boolean
}

export interface PhoneLinkStatus {
  /** The user turned it on (the server listens on the local network) */
  enabled: boolean
  running: boolean
  /** 'port-busy' or the error the server stopped with */
  error: string | null
  port: number
  pcName: string
  /** This PC's addresses on the local network, the likeliest first */
  hosts: string[]
  /** A pairing code being shown, with the QR that carries it */
  pairing: { code: string; expiresAt: number; qr: string } | null
  devices: PhoneLinkDevice[]
  /** Where Capri lives now */
  presence: 'pc' | 'phone'
}
