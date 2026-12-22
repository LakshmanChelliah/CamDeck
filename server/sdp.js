const SKIPPED = /\/(rtx|red|ulpfec|flexfec)$/i;

export function primaryCodec(producerOrConsumer) {
  const codecs = producerOrConsumer.rtpParameters?.codecs || [];
  return codecs.find((codec) => !SKIPPED.test(codec.mimeType)) || null;
}

export function primaryMime(producerOrConsumer) {
  return primaryCodec(producerOrConsumer)?.mimeType || 'unknown';
}

// SDP for an ffmpeg RTP listener. The SSRC line is omitted on purpose: a cut
// creates a new mediasoup consumer (new SSRC) aimed at the same port, and ffmpeg
// should keep reading that payload type instead of freezing until the process restarts.
export function consumerSdp(consumer, port) {
  const codec = primaryCodec(consumer);
  if (!codec) throw new Error('consumer has no primary codec');
  const name = codec.mimeType.split('/')[1];
  const channels = codec.channels ? `/${codec.channels}` : '';
  const lines = [
    'v=0',
    'o=- 0 0 IN IP4 127.0.0.1',
    's=CamDeck',
    'c=IN IP4 127.0.0.1',
    't=0 0',
    `m=${consumer.kind} ${port} RTP/AVP ${codec.payloadType}`,
    'a=rtcp-mux',
    `a=rtpmap:${codec.payloadType} ${name}/${codec.clockRate}${channels}`,
  ];
  const params = Object.entries(codec.parameters || {}).filter(([, value]) => (
    value !== undefined && typeof value !== 'object'
  ));
  if (params.length) {
    lines.push(`a=fmtp:${codec.payloadType} ${params.map(([key, value]) => `${key}=${value}`).join(';')}`);
  }
  lines.push('a=recvonly', '');
  return lines.join('\r\n');
}
