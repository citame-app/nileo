# Client care record

**Clients → client record → Ficha clínica** (web) and **Clientes → client → Ficha clínica** (desktop) gather what the team needs before a treatment:

- **Precautions** at the top: general precautions (medication, photosensitivity, allergies, pregnancy…) and every body note marked "avoid with IPL and laser".
- **Body map**: a 3D female or male body that turns all the way round. Notes are pinned where they are clicked: tattoo, mole, scar, pigmentation, precaution or other. Each note records its body area, a short description, optional details and whether light treatments must avoid it. Tattoos, moles and precautions are avoided by default.
- **Skin and hair**: Fitzpatrick phototype (I–VI) and natural hair colour, used to prefill IPL sessions and to warn about phototypes V–VI.
- **IPL sessions**: date, area, phototype, hair colour, filter (nm), fluence (J/cm², one decimal), pulse (ms, one decimal), shots, skin reaction, observations and optionally the appointment and the weeks until the next session.
- **Next recommendations** and **treatment history**.

## Permissions and privacy

Care data is health information. Reading requires client-directory access (`clients`); creating, changing and removing require `editClients`, the same rule as [private photos](client-photos.md). Customers never see it. REST responses send `cache-control: private, no-store`. Audit entries (`client.care.profile`, `client.care.mark_save`, `client.care.mark_delete`, `client.care.ipl_save`, `client.care.ipl_delete`) record only the item id, never the content.

The desktop keeps a copy so the record works without a connection. It is pulled only with `care=1` while the account has directory access. When access ends, the next pull deletes the local copy.

## Rules

### Next IPL session per area

Sessions are grouped by body area. The next date is the last session plus its own "next session in" weeks or, if it has none, the area default: face and neck 4 weeks; scalp, underarms, groin, hands and feet 6; everything else 8 (`IPL_DEFAULT_INTERVAL_WEEKS`). The average interval is shown once an area has two session dates. An area is **overdue** after its date and **soon** within 7 days. Each area shows how many notes there must be avoided, and the session form warns about them and about phototypes V–VI.

A new session starts from the last session's settings in the same area (filter, fluence, pulse, interval) and the client's phototype and hair colour. The form says the values were copied so they are reviewed.

### Treatments

Completed appointments are grouped by service (or by name for services that no longer exist). With two visits or more, the usual interval is the mean number of days between the first and the last visit, and the next visit is the last one plus that interval. A treatment is **booked** when a future booked appointment includes it, **overdue** after its date and **soon** within 14 days.

Recommendations list IPL areas and repeated treatments, most urgent first (overdue, soon, planned, booked, then by date). The web (`care-insights.ts`) and desktop (`sob_core::care`) apply the same rules and are tested separately.

### Linked profiles

When client profiles are merged, the record shows the notes and sessions of every linked profile. The general profile is the surviving profile's own one if it has been saved, otherwise the most recently saved alias. New data is always written to the surviving profile. REST writes addressed to an alias return `client_merged`; sync replays are redirected to the survivor.

### Limits

300 body notes and 1,000 IPL sessions per client; descriptions up to 80 characters, details and observations up to 2,000, general precautions up to 2,000.

## Concurrent changes

The web saves against the version it showed (`expectedUpdatedAt`). If someone else saved in between, the API answers `version_conflict`; the form keeps the draft and offers "Load the current version".

The desktop queues `care.*` mutations (see [sync protocol](sync-protocol.md)). Cloud keeps the newest write of each item: an older edit is dropped, not turned into a conflict to review. The desktop applies queued edits over its copy with the same rule, so its own changes show at once and are marked "waiting to sync" until Cloud confirms them. A rejection (no permission, limit reached, invalid data) appears in the conflict list as "Care record".

## The 3D body

The two bodies are generated procedurally in Rust (`apps/desktop/crates/core/src/body/model.rs`). Each is an implicit surface: ellipsoids and round cones shaped like a fashion mannequin (head with nose, chin and ears, neck, trunk, bust or chest, glutes, arms, mitten hands with a thumb, legs and feet), joined with smooth unions so there are no seams. Each limb blends with the trunk but not with the other limbs, so the arms and thighs keep a natural crease where they touch. The surface is polygonised with surface nets on a 6.8 mm grid, relaxed and projected back onto the surface: about 46,000 vertices and 92,000 triangles for the female body and 53,000 and 106,000 for the male one. Every vertex is assigned to one of 23 named areas. Area codes are stable and shared with the API (`BODY_REGIONS`). The generator uses only basic arithmetic and square roots, so every platform builds the same mesh.

- **Web**: `apps/web/public/models/body-{female,male}.bin` (SOBBODY1: quantised positions, area ids and 16-bit triangle indices; 0.9 and 1 MB, cached) is drawn with three.js in a chunk that only loads when the tab opens. Drag or use the arrow keys to turn, wheel, pinch or +/− to zoom, buttons for front, left, back and right. The area under the pointer is named; hidden pins show faintly through the body. Without WebGL the notes stay available as a list.
- **Desktop**: the same files are embedded in the binary (building the body takes about a second, decoding it a few milliseconds) and drawn by a software renderer (`body/render.rs`), so it needs no GPU features. Drag to turn, wheel to zoom.

A point is stored in model metres (y up, feet at 0, facing +z, the client's left at +x). Switching between the female and male body keeps each note's area and moves its pin to the nearest point of the other body.

After changing the model, refresh the web assets with:

```sh
cd apps/desktop
cargo run --release -p sob-core --example export_body
```

`cargo test -p sob-core body` fails while the exported files differ from the generated body, a body exceeds the format's 65,536 vertices, or the area list differs from the contracts. Pass a directory to the exporter to also write preview renders.

## Verification

- Database and contracts: tables, constraints and sync triggers (migration `0132_client_care.sql`).
- API (`apps/api/src/modules/clients/care.test.ts`): permissions, linked profiles, version conflicts, last-writer-wins replays, limits, audit without content and the sync projection.
- Web: insights rules and the tab (precautions, pinning a note, IPL prefill and decimal commas, stale drafts, read-only access).
- Desktop core: rules, the replica (linked profiles, queued edits never hiding a newer Cloud change, losing and gaining access), body mesh, rendering, picking and the exported assets.
- Desktop app (GPUI): dragging turns the body, pinning and saving a note offline, IPL prefill and validation, read-only access.
- Live: a note created on the desktop without a connection reaches Cloud on the next sync and its removal syncs back.
