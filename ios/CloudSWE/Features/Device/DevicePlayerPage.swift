import Foundation

/// The page the device player's web view runs. iOS has no WebRTC player of its own outside WebKit, so the stream
/// plays in a web view: the page receives the device's screen over WHEP and tells the app when the first frame
/// shows and when the stream is lost, which includes a stream that stays connected and stops sending. It loads nothing but the stream, and the address arrives as an argument,
/// never as markup.
nonisolated enum DevicePlayerPage {
    /// The message handler the page posts to: `{ state: "playing", width, height }` or `{ state: "ended" }`.
    static let handler = "device"

    static let html = """
        <!doctype html>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
        <meta http-equiv="Content-Security-Policy"
          content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src https:; media-src mediastream: blob:">
        <style>
          html, body { margin: 0; height: 100%; background: transparent; overflow: hidden; }
          video { display: block; width: 100%; height: 100%; object-fit: contain; }
        </style>
        <video id="screen" autoplay muted playsinline></video>
        <script>
          const say = (message) => window.webkit.messageHandlers.\(handler).postMessage(message);
          const video = document.getElementById('screen');
          let current = null;

          // The size arrives with the first frame, and again when the device rotates.
          video.addEventListener('resize', () => {
            if (video.videoWidth > 0) say({ state: 'playing', width: video.videoWidth, height: video.videoHeight });
          });

          const gathered = (peer) => new Promise((done) => {
            if (peer.iceGatheringState === 'complete') return done();
            peer.addEventListener('icegatheringstatechange', () => peer.iceGatheringState === 'complete' && done());
            setTimeout(done, 2000);
          });

          window.devicePlayer = {
            async play(url) {
              this.stop();
              const peer = new RTCPeerConnection();
              current = peer;
              const ended = () => { if (current === peer) { current = null; peer.close(); say({ state: 'ended' }); } };
              const media = new MediaStream();
              video.srcObject = media;
              peer.addTransceiver('video', { direction: 'recvonly' });
              peer.addTransceiver('audio', { direction: 'recvonly' });
              peer.addEventListener('track', (event) => media.addTrack(event.track));
              peer.addEventListener('connectionstatechange', () => {
                if (peer.connectionState === 'failed' || peer.connectionState === 'closed') ended();
              });
              // A stream that connects and then shows nothing is as lost as one that never connects.
              setTimeout(() => { if (current === peer && video.videoWidth === 0) ended(); }, 15000);
              // A device that stops leaves the connection open and the last frame on screen (seen on Revyl: still
              // "connected" 50 s after the stop). A running one sends frames even when its screen is still, so no
              // new packets for a few seconds means the stream is over.
              let packets = -1;
              let quiet = 0;
              const watch = setInterval(async () => {
                if (current !== peer) return clearInterval(watch);
                let now = 0;
                for (const report of (await peer.getStats()).values()) {
                  if (report.type === 'inbound-rtp' && report.kind === 'video') now = report.packetsReceived || 0;
                }
                quiet = now > packets ? 0 : quiet + 1;
                packets = now;
                if (now > 0 && quiet >= 3) ended();
              }, 2000);
              try {
                await peer.setLocalDescription(await peer.createOffer());
                await gathered(peer);
                const answer = await fetch(url, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/sdp' },
                  body: peer.localDescription.sdp,
                });
                if (!answer.ok) throw new Error('refused');
                await peer.setRemoteDescription({ type: 'answer', sdp: await answer.text() });
              } catch {
                ended();
              }
            },
            stop() {
              const peer = current;
              current = null;
              if (peer) peer.close();
              video.srcObject = null;
            },
          };
        </script>
        """
}
