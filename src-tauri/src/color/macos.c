#include <ColorSync/ColorSync.h>
#include <CoreGraphics/CoreGraphics.h>
#include <ImageIO/ImageIO.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

static void release(CFTypeRef object) {
    if (object) CFRelease(object);
}

static ColorSyncProfileRef print_profile(const uint8_t *bytes, size_t length) {
    if (!length) return ColorSyncProfileCreateWithName(kColorSyncGenericCMYKProfile);
    CFDataRef data = CFDataCreate(NULL, bytes, (CFIndex)length);
    if (!data) return NULL;
    ColorSyncProfileRef profile = ColorSyncProfileCreate(data, NULL);
    CFRelease(data);
    if (profile && !ColorSyncProfileVerify(profile, NULL, NULL)) {
        CFRelease(profile);
        return NULL;
    }
    return profile;
}

static CFStringRef print_intent(uint8_t intent) {
    return intent ? kColorSyncRenderingIntentPerceptual : kColorSyncRenderingIntentRelative;
}

static ColorSyncTransformRef transform(ColorSyncProfileRef input, ColorSyncProfileRef output,
                                      CFStringRef intent) {
    const void *keys[] = {kColorSyncProfile, kColorSyncTransformTag, kColorSyncRenderingIntent,
                          kColorSyncBlackPointCompensation};
    const void *source[] = {input, kColorSyncTransformDeviceToPCS, intent, kCFBooleanFalse};
    const void *destination[] = {output, kColorSyncTransformPCSToDevice, intent, kCFBooleanFalse};
    CFDictionaryRef first = CFDictionaryCreate(NULL, keys, source, 4,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    CFDictionaryRef last = CFDictionaryCreate(NULL, keys, destination, 4,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    const void *profiles[] = {first, last};
    CFArrayRef sequence = first && last ? CFArrayCreate(NULL, profiles, 2, &kCFTypeArrayCallBacks) : NULL;
    ColorSyncTransformRef result = sequence ? ColorSyncTransformCreate(sequence, NULL) : NULL;
    release(sequence);
    release(last);
    release(first);
    return result;
}

bool paint_prepare_proof(const uint8_t *profile_bytes, size_t profile_length, uint8_t intent, bool paper, bool p3,
                         size_t edge, uint8_t *rgb, uint8_t *cmyk, char *label, size_t label_length) {
    if (edge < 2 || edge > 65) return false;
    ColorSyncProfileRef printer = print_profile(profile_bytes, profile_length);
    ColorSyncProfileRef working = ColorSyncProfileCreateWithName(p3 ? kColorSyncDisplayP3Profile : kColorSyncSRGBProfile);
    ColorSyncTransformRef separate = NULL;
    ColorSyncTransformRef simulate = NULL;
    uint16_t *wide_rgb = NULL;
    uint16_t *wide_ink = NULL;
    bool success = false;
    if (!printer || !working) goto done;

    separate = transform(working, printer, print_intent(intent));
    simulate = transform(printer, working, paper ? kColorSyncRenderingIntentAbsolute : kColorSyncRenderingIntentRelative);
    if (!separate || !simulate) goto done;
    size_t width = edge * edge;
    size_t samples = width * edge;
    if (p3) {
        wide_rgb = malloc(samples * 3 * sizeof(uint16_t));
        wide_ink = malloc(samples * 4 * sizeof(uint16_t));
        if (!wide_rgb || !wide_ink) goto done;
    }

    for (size_t blue = 0; blue < edge; blue++) {
        for (size_t green = 0; green < edge; green++) {
            for (size_t red = 0; red < edge; red++) {
                size_t sample = ((blue * edge + green) * edge + red) * 3;
                const size_t coordinates[] = {red, green, blue};
                for (size_t channel = 0; channel < 3; channel++) {
                    size_t value = (coordinates[channel] * (p3 ? 65535 : 255) + (edge - 1) / 2) / (edge - 1);
                    if (p3) wide_rgb[sample + channel] = (uint16_t)value;
                    else rgb[sample + channel] = (uint8_t)value;
                }
            }
        }
    }
    ColorSyncDataDepth depth = p3 ? kColorSync16BitInteger : kColorSync8BitInteger;
    size_t row_bytes = width * (p3 ? sizeof(uint16_t) : sizeof(uint8_t));
    void *proof_pixels = p3 ? (void *)wide_rgb : rgb;
    void *separated = p3 ? (void *)wide_ink : cmyk;
    success = ColorSyncTransformConvert(separate, width, edge, separated, depth, kColorSyncAlphaNone, row_bytes * 4,
                    proof_pixels, depth, kColorSyncAlphaNone, row_bytes * 3, NULL)
        && ColorSyncTransformConvert(simulate, width, edge, proof_pixels, depth, kColorSyncAlphaNone, row_bytes * 3,
                    separated, depth, kColorSyncAlphaNone, row_bytes * 4, NULL);
    if (success) {
        if (p3) {
            memcpy(rgb, wide_rgb, samples * 3 * sizeof(uint16_t));
            for (size_t sample = 0; sample < samples * 4; sample++) cmyk[sample] = (uint8_t)((wide_ink[sample] + 128) / 257);
        }
        CFStringRef description = ColorSyncProfileCopyDescriptionString(printer);
        if (description && !CFStringGetCString(description, label, (CFIndex)label_length, kCFStringEncodingUTF8)) label[0] = '\0';
        release(description);
    }

done:
    free(wide_ink);
    free(wide_rgb);
    release(simulate);
    release(separate);
    release(working);
    release(printer);
    return success;
}

static void release_pixels(void *info, const void *data, size_t size) {
    (void)info;
    (void)size;
    free((void *)data);
}

static uint16_t tiff_u16(const uint8_t *bytes, bool little) {
    return little ? ((uint16_t)bytes[1] << 8) | bytes[0] : ((uint16_t)bytes[0] << 8) | bytes[1];
}

static uint32_t tiff_u32(const uint8_t *bytes, bool little) {
    return ((uint32_t)tiff_u16(bytes + (little ? 2 : 0), little) << 16) | tiff_u16(bytes + (little ? 0 : 2), little);
}

static void write_tiff_u32(uint8_t *bytes, uint32_t value, bool little) {
    for (int index = 0; index < 4; index++) bytes[little ? index : 3 - index] = (uint8_t)(value >> (index * 8));
}

static bool preserve_tiff_profile(CFMutableDataRef tiff, CFDataRef profile) {
    size_t length = (size_t)CFDataGetLength(tiff);
    size_t profile_length = (size_t)CFDataGetLength(profile);
    if (length < 8 || profile_length < 132 || profile_length >= UINT32_MAX) return false;
    const uint8_t *bytes = CFDataGetBytePtr(tiff);
    bool little = bytes[0] == 'I' && bytes[1] == 'I';
    if ((!little && (bytes[0] != 'M' || bytes[1] != 'M')) || tiff_u16(bytes + 2, little) != 42) return false;
    size_t directory = tiff_u32(bytes + 4, little);
    if (directory > length - 2) return false;
    uint16_t entries = tiff_u16(bytes + directory, little);
    if (entries > (length - directory - 2) / 12) return false;
    for (size_t index = 0; index < entries; index++) {
        size_t entry = directory + 2 + index * 12;
        if (tiff_u16(bytes + entry, little) != 34675) continue;
        if (tiff_u16(bytes + entry + 2, little) != 7) return false;
        size_t stored_length = tiff_u32(bytes + entry + 4, little);
        size_t offset = tiff_u32(bytes + entry + 8, little);
        if (stored_length < 132 || offset > length || stored_length > length - offset) return false;
        // ImageIO may rewrite the profile's rendering intent. Keep the selected ICC bytes in the TIFF tag.
        if (stored_length == profile_length) {
            CFDataReplaceBytes(tiff, CFRangeMake((CFIndex)offset, (CFIndex)stored_length),
                               CFDataGetBytePtr(profile), (CFIndex)profile_length);
        } else {
            size_t aligned = length + (length & 1);
            if (aligned > UINT32_MAX - profile_length) return false;
            if (aligned != length) CFDataSetLength(tiff, (CFIndex)aligned);
            CFDataAppendBytes(tiff, CFDataGetBytePtr(profile), (CFIndex)profile_length);
            uint8_t *field = CFDataGetMutableBytePtr(tiff) + entry;
            write_tiff_u32(field + 4, (uint32_t)profile_length, little);
            write_tiff_u32(field + 8, (uint32_t)aligned, little);
        }
        return true;
    }
    return false;
}

static CFDataRef write_tiff(CGImageRef image, CFDataRef profile) {
    if (!image) return NULL;
    CFMutableDataRef result = CFDataCreateMutable(NULL, 0);
    if (!result) return NULL;
    CGImageDestinationRef destination = CGImageDestinationCreateWithData(result, CFSTR("public.tiff"), 1, NULL);
    if (!destination) {
        CFRelease(result);
        return NULL;
    }
    int lzw = 5;
    CFNumberRef compression = CFNumberCreate(NULL, kCFNumberIntType, &lzw);
    const void *tiff_keys[] = {kCGImagePropertyTIFFCompression};
    const void *tiff_values[] = {compression};
    CFDictionaryRef tiff = compression ? CFDictionaryCreate(NULL, tiff_keys, tiff_values, 1,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks) : NULL;
    const void *keys[] = {kCGImagePropertyTIFFDictionary};
    const void *values[] = {tiff};
    CFDictionaryRef properties = tiff ? CFDictionaryCreate(NULL, keys, values, 1,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks) : NULL;
    CGImageDestinationAddImage(destination, image, properties);
    bool success = CGImageDestinationFinalize(destination);
    release(properties);
    release(tiff);
    release(compression);
    CFRelease(destination);
    if (success && (!profile || preserve_tiff_profile(result, profile))) return result;
    CFRelease(result);
    return NULL;
}

static CGImageRef separate_image(CGContextRef rgb, size_t width, size_t height,
                                 ColorSyncProfileRef printer, uint8_t intent) {
    ColorSyncProfileRef srgb = ColorSyncProfileCreateWithName(kColorSyncSRGBProfile);
    ColorSyncTransformRef conversion = srgb ? transform(srgb, printer, print_intent(intent)) : NULL;
    CGImageRef result = NULL;
    if (conversion) {
        size_t stride = width * 4;
        uint8_t *ink = malloc(stride * height);
        if (ink && ColorSyncTransformConvert(conversion, width, height, ink, kColorSync8BitInteger,
                  kColorSyncAlphaNone, stride, CGBitmapContextGetData(rgb), kColorSync8BitInteger,
                  kColorSyncAlphaNoneSkipLast, CGBitmapContextGetBytesPerRow(rgb), NULL)) {
            CFDataRef icc = ColorSyncProfileCopyData(printer, NULL);
            CGColorSpaceRef space = icc ? CGColorSpaceCreateWithICCData(icc) : NULL;
            CGDataProviderRef data = space ? CGDataProviderCreateWithData(NULL, ink, stride * height, release_pixels) : NULL;
            if (data) {
                result = CGImageCreate(width, height, 8, 32, stride, space, kCGImageAlphaNone, data, NULL, false,
                                       kCGRenderingIntentDefault);
                ink = NULL;
            }
            release(data);
            release(space);
            release(icc);
        }
        free(ink);
    }
    release(conversion);
    release(srgb);
    return result;
}

static size_t image_property(CFDictionaryRef properties, CFStringRef key) {
    if (!properties) return 0;
    CFNumberRef number = CFDictionaryGetValue(properties, key);
    int value = 0;
    if (!number || CFGetTypeID(number) != CFNumberGetTypeID() || !CFNumberGetValue(number, kCFNumberIntType, &value)) return 0;
    return value > 0 ? (size_t)value : 0;
}

static bool image_bounds(size_t width, size_t height) {
    return width && height && width <= 8192 && height <= 8192 && width * height <= 64000000;
}

CFDataRef paint_display_p3_profile(void) {
    CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceDisplayP3);
    CFDataRef profile = space ? CGColorSpaceCopyICCData(space) : NULL;
    release(space);
    return profile;
}

static void orient_pixels(uint8_t *output, const uint8_t *input, size_t width, size_t height,
                          size_t output_width, size_t orientation) {
    for (size_t y = 0; y < height; y++) {
        for (size_t x = 0; x < width; x++) {
            size_t dx = x, dy = y;
            switch (orientation) {
                case 2: dx = width - 1 - x; break;
                case 3: dx = width - 1 - x; dy = height - 1 - y; break;
                case 4: dy = height - 1 - y; break;
                case 5: dx = y; dy = x; break;
                case 6: dx = height - 1 - y; dy = x; break;
                case 7: dx = height - 1 - y; dy = width - 1 - x; break;
                case 8: dx = y; dy = width - 1 - x; break;
            }
            memcpy(output + (dy * output_width + dx) * 8, input + (y * width + x) * 8, 8);
        }
    }
}

CFDataRef paint_decode_p3(const uint8_t *bytes, size_t length) {
    CFDataRef input = CFDataCreateWithBytesNoCopy(NULL, bytes, (CFIndex)length, kCFAllocatorNull);
    CGImageSourceRef source = input ? CGImageSourceCreateWithData(input, NULL) : NULL;
    CFDictionaryRef properties = source ? CGImageSourceCopyPropertiesAtIndex(source, 0, NULL) : NULL;
    size_t width = image_property(properties, kCGImagePropertyPixelWidth);
    size_t height = image_property(properties, kCGImagePropertyPixelHeight);
    size_t orientation = image_property(properties, kCGImagePropertyOrientation);
    release(properties);
    CGImageRef image = source && image_bounds(width, height) ? CGImageSourceCreateImageAtIndex(source, 0, NULL) : NULL;
    release(source);
    release(input);
    if (!image) return NULL;
    if (CGImageGetWidth(image) != width || CGImageGetHeight(image) != height) {
        CGImageRelease(image);
        return NULL;
    }

    CFMutableDataRef result = CFDataCreateMutable(NULL, 0);
    if (!result) {
        CGImageRelease(image);
        return NULL;
    }
    CFDataSetLength(result, 8 + (CFIndex)(width * height * 8));
    uint8_t *destination = CFDataGetMutableBytePtr(result) + 8;
    bool oriented = orientation >= 2 && orientation <= 8;
    CGColorSpaceRef p3 = CGColorSpaceCreateWithName(kCGColorSpaceDisplayP3);
    CGContextRef context = p3 ? CGBitmapContextCreate(oriented ? NULL : destination, width, height, 16, width * 8, p3,
        kCGBitmapByteOrder16Little | kCGImageAlphaPremultipliedLast) : NULL;
    release(p3);
    if (!context) {
        CGImageRelease(image);
        CFRelease(result);
        return NULL;
    }

    CGContextSetBlendMode(context, kCGBlendModeCopy);
    CGContextDrawImage(context, CGRectMake(0, 0, width, height), image);
    bool swapped = orientation >= 5 && orientation <= 8;
    uint32_t bounds[] = {(uint32_t)(swapped ? height : width), (uint32_t)(swapped ? width : height)};
    memcpy(destination - 8, bounds, 8); // macOS targets use little-endian samples and dimensions.
    if (oriented) orient_pixels(destination, CGBitmapContextGetData(context), width, height, bounds[0], orientation);
    CGContextRelease(context);
    CGImageRelease(image);
    return result;
}

static bool p3_separate(uint8_t *ink, const uint8_t *rgba, size_t width, size_t height,
                        ColorSyncProfileRef printer, uint8_t intent) {
    ColorSyncProfileRef p3 = ColorSyncProfileCreateWithName(kColorSyncDisplayP3Profile);
    ColorSyncTransformRef conversion = p3 ? transform(p3, printer, print_intent(intent)) : NULL;
    release(p3);
    if (!conversion) return false;
    const size_t rows_per_band = 32;
    uint16_t *scratch = malloc(width * rows_per_band * 3 * sizeof(uint16_t));
    bool success = scratch != NULL;
    for (size_t y = 0; success && y < height; y += rows_per_band) {
        size_t rows = height - y < rows_per_band ? height - y : rows_per_band;
        for (size_t i = 0; i < width * rows; i++) {
            uint16_t pixel[4];
            memcpy(pixel, rgba + (y * width + i) * 8, 8);
            for (size_t channel = 0; channel < 3; channel++) {
                uint32_t value = pixel[channel] + (65535u - pixel[3]);
                scratch[i * 3 + channel] = (uint16_t)(value > 65535u ? 65535u : value);
            }
        }
        success = ColorSyncTransformConvert(conversion, width, rows, ink + y * width * 8, kColorSync16BitInteger,
            kColorSyncAlphaNone, width * 8, scratch, kColorSync16BitInteger, kColorSyncAlphaNone, width * 6, NULL);
    }
    free(scratch);
    CFRelease(conversion);
    return success;
}

static CFDataRef write_png16(CGImageRef image) {
    CFMutableDataRef result = CFDataCreateMutable(NULL, 0);
    if (!result) return NULL;
    CGImageDestinationRef destination = CGImageDestinationCreateWithData(result, CFSTR("public.png"), 1, NULL);
    if (destination) CGImageDestinationAddImage(destination, image, NULL);
    bool success = destination && CGImageDestinationFinalize(destination);
    release(destination);
    if (success) return result;
    CFRelease(result);
    return NULL;
}

CFDataRef paint_encode_p3(const uint8_t *pixels, size_t width, size_t height, uint8_t output,
                          const uint8_t *profile, size_t profile_length, uint8_t intent) {
    if (!image_bounds(width, height) || output > 2) return NULL;
    bool cmyk = output == 2;
    ColorSyncProfileRef printer = cmyk ? print_profile(profile, profile_length) : NULL;
    CFDataRef icc = NULL;
    CGColorSpaceRef space = NULL;
    CGDataProviderRef provider = NULL;
    size_t size = width * height * 8;
    if (cmyk) {
        if (printer) {
            icc = profile_length ? CFDataCreateWithBytesNoCopy(NULL, profile, (CFIndex)profile_length, kCFAllocatorNull)
                                 : ColorSyncProfileCopyData(printer, NULL);
            space = icc ? CGColorSpaceCreateWithICCData(icc) : NULL;
            uint8_t *ink = space ? malloc(size) : NULL;
            if (ink && p3_separate(ink, pixels, width, height, printer, intent)) {
                provider = CGDataProviderCreateWithData(NULL, ink, size, release_pixels);
            }
            if (!provider) free(ink);
        }
    } else {
        space = CGColorSpaceCreateWithName(kCGColorSpaceDisplayP3);
        icc = space ? CGColorSpaceCopyICCData(space) : NULL;
        provider = CGDataProviderCreateWithData(NULL, pixels, size, NULL);
    }
    CGBitmapInfo layout = kCGBitmapByteOrder16Little | (cmyk ? kCGImageAlphaNone : kCGImageAlphaPremultipliedLast);
    CGImageRef image = space && provider && icc ? CGImageCreate(width, height, 16, 64, width * 8, space,
        layout, provider, NULL, false, kCGRenderingIntentDefault) : NULL;
    CFDataRef result = image ? (output == 0 ? write_png16(image) : write_tiff(image, icc)) : NULL;
    release(image);
    release(provider);
    release(space);
    release(icc);
    release(printer);
    return result;
}

CFDataRef paint_color_tiff(const uint8_t *png, size_t png_length, const uint8_t *profile, size_t profile_length,
                           uint8_t intent, bool cmyk) {
    CFDataRef input = CFDataCreateWithBytesNoCopy(NULL, png, (CFIndex)png_length, kCFAllocatorNull);
    CGImageSourceRef source = input ? CGImageSourceCreateWithData(input, NULL) : NULL;
    CGImageRef image = source ? CGImageSourceCreateImageAtIndex(source, 0, NULL) : NULL;
    release(source);
    release(input);
    if (!image) return NULL;

    size_t width = CGImageGetWidth(image);
    size_t height = CGImageGetHeight(image);
    if (!image_bounds(width, height)) {
        CGImageRelease(image);
        return NULL;
    }
    CGColorSpaceRef srgb = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGBitmapInfo layout = kCGBitmapByteOrder32Big | (cmyk ? kCGImageAlphaNoneSkipLast : kCGImageAlphaPremultipliedLast);
    CGContextRef context = srgb ? CGBitmapContextCreate(NULL, width, height, 8, 0, srgb, layout) : NULL;
    release(srgb);
    if (!context) {
        CGImageRelease(image);
        return NULL;
    }
    CGRect bounds = CGRectMake(0, 0, width, height);
    if (cmyk) {
        CGContextSetRGBFillColor(context, 1.0, 1.0, 1.0, 1.0);
        CGContextFillRect(context, bounds);
    }
    CGContextDrawImage(context, bounds, image);
    CGImageRelease(image);

    ColorSyncProfileRef printer = cmyk ? print_profile(profile, profile_length) : NULL;
    CFDataRef original_icc = NULL;
    if (printer) {
        original_icc = profile_length ? CFDataCreateWithBytesNoCopy(NULL, profile, (CFIndex)profile_length, kCFAllocatorNull)
                                      : ColorSyncProfileCopyData(printer, NULL);
    }
    CGImageRef tagged = cmyk ? (printer ? separate_image(context, width, height, printer, intent) : NULL)
                             : CGBitmapContextCreateImage(context);
    release(printer);
    CGContextRelease(context);
    CFDataRef result = !cmyk || original_icc ? write_tiff(tagged, original_icc) : NULL;
    release(original_icc);
    release(tagged);
    return result;
}
