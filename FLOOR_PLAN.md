# Trygr floor plan

**Available in the dashboard.** The goal is to open Trygr, choose a floor or the yard, and see what is happening there. The first useful map can be as small as one room with two devices. Choose **Edit layout** to change a plan and **Save layout** to publish the edits. Setup should work with an ordinary phone camera, a browser, and the device inventory the bridge already has.

## Start with the workshop

1. Open **Floor plan**. Use the generated starter layout if available, or choose **Add level** and name the level that contains the workshop. A level can use a blank canvas, an uploaded sketch or plan, or a snapshot of the Eufy map.
2. Draw a rectangle around the workshop and name it. Use **Move corner** or **Add corner** if the shape needs adjusting. Room outlines are optional for placing the first device.
3. In **Edit layout**, select an existing pin and choose **Move device**, or choose a device from **Unplaced devices**. Tap the doorway for **Workshop Door** and the ceiling position for **Workshop main overhead light**. Select **Save layout**.
4. Switch to **View**. Opening the physical door should change its pin to **Open**. When the existing Trygr turns on the light, its pin should show the latest reported state. Tap the light and choose **Turn off** to issue a one-time switch command.

This is the first acceptance test. Also verify that the layout survives a bridge restart, that an old observation shows its age, and that moving either pin leaves the door-to-light automation intact.

## Everyday use and editing

Give each floor and **Outside** its own 2D overhead canvas. A level picker should reach every area in one step. An optional staircase or doorway marker can link directly to its counterpart on another level. Outdoors, a named area can be a driveway, patio, or detached workshop.

In **View**, show state using a short label and an icon so a user can distinguish **Open**, **Closed**, **On**, **Off**, and **Unknown** without relying on color. Show the last observation time on tap. For a controllable device, expose the action its adapter supports and indicate when a command is pending or failed. For a sensor, show its reading. Where an integration reports only the last requested state, label it accordingly.

In **Edit layout**, support both drag-to-move and select-then-tap placement on a phone. Let users rename and reshape rooms, move a device to another level, undo the last edit, and remove a pin. **Remove pin** returns the device to the unplaced tray and preserves the device and its rules.

## Sources for the first layout

### Automatic starter layout

When a deployment has discovered devices but no saved layout or map image, opening **Floor plan** should immediately show an editable overhead view. Label it **Generated layout · approximate positions**. The pins should show the same device states and offer the same controls as manually placed pins.

- **Known rooms.** Preserve room assignments from Ring, Kasa, or other integrations when available. Device records can carry a room name. Ring alarm devices also supply room IDs when available. Create one labeled rectangle per known room and randomly arrange the rectangles without overlap. Put each device in its assigned room. Give devices with missing or conflicting assignments their own shared **Unassigned** room.
- **No known rooms.** Create one large room called **My space**. For each room, shuffle a set of spaced pin positions and assign one to each device. Size the room to fit its device count so every pin can be tapped individually.
- **No devices yet.** Show an empty state with **Refresh devices** and **Create layout**. Generate the starter layout when the first devices arrive if the user hasn't already created one.

Save the generated layout once per deployment. Refreshing the page, updating device state, and restarting the bridge must preserve room positions, pin positions, and user edits. Later discoveries go into the placement tray. Users can rename rooms, move devices between them, and align the layout to an uploaded or Eufy background later.

For acceptance, try a fresh deployment with two known rooms and one unassigned device, then another with devices and no room metadata. Every discovered device should appear once in both cases. Move one pin, refresh the inventory, and restart the bridge to verify that it stays where the user put it.

### Other starting points

| Source | How Trygr would use it |
| --- | --- |
| Device inventory | Populate the placement tray from cached IDs, names, vendors, and types. Resolve state and observation time from the bridge whenever the plan is viewed. Room guesses need user review, especially when discovery returns similar names. |
| Eufy X10 map | Let the user choose the floor and copy the current PNG as its background. The existing collector updates one active image per robot. A saved snapshot keeps pins aligned when a later cleaning run changes that image. |
| Sketch, survey, or blank canvas | Accept a photo or image the user can reuse, or let them draw rooms and outdoor areas directly. Support rotation and optional scale calibration by marking two points a known distance apart. |
| Satellite imagery | Consider an optional online satellite view for outdoor orientation. Use a user-owned or suitably licensed image for a persistent, editable background. Google restricts storing its tiles and tracing features from them. [Google Map Tiles policies](https://developers.google.com/maps/documentation/tile/policies) |

Store the layout on the M1 Mac mini alongside persistent bridge state. Give each level a stable coordinate space, with separate records for its background and alignment, room outlines, links to other levels, and device pins. A pin needs a device ID, level, position, and optional room. Keeping pin positions independent of image pixels lets the editor zoom on a phone or replace and realign a background without moving every device.

## Future option: capturing a walkthrough with the available hardware

Use either the **OnePlus 13** or **Pixel 11 Pro** with its normal camera and microphone. The **Framework 13 Pro** provides a larger screen for reviewing clips, correcting room shapes, and placing pins. The **M1 Mac mini** hosts Trygr, the saved plans, and any future local import service. This workflow requires no LiDAR or dedicated scanning app.

1. Record a separate clip for each floor and one for the outside. Begin at a recognizable entrance. Say the level and room name as you enter, pause at doorways, and show how adjoining spaces connect.
2. Point at each device or its mounting location and say its Trygr name if known. For example, “I'm entering the workshop from the garage. This contact sensor is Workshop Door. Workshop main overhead light is in the center of the ceiling.” At stairs, name both levels.
3. If scale matters, measure one visible span and identify both ends in the recording or in a note. A rough sketch marked with that distance also works. Ordinary video can support a schematic; dimensions inferred from perspective still need checking.
4. A future importer would extract timestamped frames and a transcript, then propose room outlines, links, and device placements in the same format used by the manual editor. Each suggestion should link to its supporting frame or narration. If the clip identifies the room but leaves the mounting position unclear, put the device in that room's placement tray.
5. Review the draft on the Framework or either phone before saving it. Accept, move, or dismiss each uncertain placement. A local import should let the user discard the source recording after review while retaining the approved plan.

## Delivery order

Build the editor, device states, and one-time controls first. Use the workshop test to validate the complete flow on both a phone and the laptop. Next, map a second level and an outdoor area, then verify stair and doorway navigation. Add assisted video import once its proposed output can be corrected in the working editor. The manual workflow is useful on day one and supplies a reference plan for evaluating the importer.
