# Opti-VGI Site-Limit Sidecar: access and operation

`tools/optivgi-sidecar/app.py` is a small Flask service that holds the fleet's
site power cap. Opti-VGI polls it each SCM cycle; `server/bridge.ts` writes to
it at the start of a run.

It binds `0.0.0.0:5000` in its container; map that to whatever host port suits
your deployment (the examples below use `5100`).

## No authentication by default: keep it off public networks

Anyone who can reach the service can rewrite or clear the fleet's site power
cap with one unauthenticated HTTP request. The app ships without a login, an
API key, or an IP check.

Keep it off public and shared networks. Reach it only over a private link: an
SSH tunnel, a VPN, or a container-internal network. Never open the port on a
public-facing host.

A firewall rule scoped to "my IP" doesn't help much here. The service still
has zero authentication, so your source IP becomes the only control, and that
IP is often shared by anyone behind the same NAT: a corporate network, a VPN
exit, a coffee shop.

Example tunnel, if the sidecar runs on a remote host:

```bash
ssh -N -L 5100:localhost:5100 -i <key.pem> <user>@<host>
```

Then point the bridge at it the usual way:

```bash
OPTIVGI_SIDECAR_URL=http://localhost:5100
```

Check it is up:

```bash
curl -s http://localhost:5100/site_limit_schedule
```

## Optional shared secret

Set `OPTIVGI_SIDECAR_TOKEN` on the sidecar to require a bearer token:

```yaml
environment:
  OPTIVGI_SIDECAR_TOKEN: "<a long random string>"
```

Then set the same value where the bridge runs. The bridge sends it on both
the POST and the DELETE:

```bash
OPTIVGI_SIDECAR_TOKEN=<same string>
```

Manual calls need the header:

```bash
curl -s -H "Authorization: Bearer $OPTIVGI_SIDECAR_TOKEN" \
  http://localhost:5100/site_limit_schedule
```

Notes:

- **Opt-in.** Leave the variable unset and the sidecar behaves as before,
  logging a warning on the first request so you can see the open state.
- **Keep the port private regardless.** A shared secret sent in a header over
  plain HTTP is only as safe as the network it crosses. The private network
  link is your real protection; this token just adds a layer on top.
- `hmac.compare_digest` compares the token, so an attacker can't recover it by
  timing the comparison.

## Endpoints

| Method | Path | Effect |
|---|---|---|
| `POST` | `/site_limit_schedule` | Replace the schedule outright |
| `GET` | `/site_limit_schedule` | Read the currently active cap |
| `DELETE` | `/site_limit_schedule` | Clear the schedule (idempotent) |

`kw: 0` is **valid**: it means full curtailment, and the service must accept
it. Validation here must be a shape check, never a truthiness check.

With no schedule active the sidecar falls back to `SITE_POWER_LIMIT_KW`
(default `50`).

State lives in `/tmp/optivgi_schedule.json`, written with atomic `os.replace()`
so multiple WSGI workers stay consistent. Override the path with
`OPTIVGI_STATE_FILE`.

## Related

- `OPTIVGI_SIDECAR_URL` defaults to `http://localhost:5100`. That's correct
  only while your private link to the sidecar stays up. Dispatch is gated on
  whether the run's CSMS looks like a raw IP host (`isEc2CsmsUrl()`,
  `server/urlSanitize.ts`), not on this URL's own hostname. If the CSMS is a
  raw-IP host but the link to the sidecar is down, injection fails instead of
  silently skipping, and the run proceeds **uncapped**. `run_manifest.json`
  records the failure as `site_limit_injection.status: "failed"` instead of
  only logging it. See `docs/contracts/run_manifest.md`.
