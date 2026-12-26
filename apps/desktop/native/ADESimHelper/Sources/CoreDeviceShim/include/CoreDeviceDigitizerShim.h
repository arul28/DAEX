#pragma once
#include <stdbool.h>
#include <stdint.h>

struct SSCoreDeviceTouch { double x, y; };
bool SSCoreDeviceDigitizerAvailable(void);
// Coordinates are normalized in the panel's native orientation. Contacts retain
// their identity across reports, including the final report with touching=false.
bool SSCoreDeviceSendTouches(void *capability, uint32_t serviceID,
                             const struct SSCoreDeviceTouch *contacts,
                             uint8_t count, bool touching, uint32_t edge);
// ADE patch: the same report with optional per-contact HID identities (NULL
// uses 1..count), the time the finger was really there (mach_absolute_time
// ticks; 0 means now), and which contacts are down (bit i is contacts[i]).
// UIKit reads fling velocity from the reports' times, so a live finger's
// samples must carry their own rather than the moment they were sent.
bool SSCoreDeviceSendTouchesAt(void *capability, uint32_t serviceID,
                               const struct SSCoreDeviceTouch *contacts,
                               const uint8_t *identities,
                               uint8_t count, uint8_t touchingMask, uint32_t edge,
                               uint64_t timestamp);
