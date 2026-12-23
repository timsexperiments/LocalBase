// SPDX-FileCopyrightText: TimsExperiments
// SPDX-License-Identifier: AGPL-3.0-or-later
// Links in place of libvulkan, so that a program starts without it and finds no Vulkan device.
#include <dlfcn.h>
#include <vulkan/vulkan.h>

static void * libvulkan(const char * symbol) {
    static void * library;
    if (library == NULL) {
        library = dlopen("libvulkan.so.1", RTLD_NOW | RTLD_LOCAL);
    }
    return library == NULL ? NULL : dlsym(library, symbol);
}

static VkResult no_vulkan(void) {
    return VK_ERROR_INITIALIZATION_FAILED;
}

PFN_vkVoidFunction vkGetInstanceProcAddr(VkInstance instance, const char * name) {
    PFN_vkGetInstanceProcAddr find = (PFN_vkGetInstanceProcAddr) libvulkan("vkGetInstanceProcAddr");
    return find == NULL ? (PFN_vkVoidFunction) no_vulkan : find(instance, name);
}

// A device to call these with exists only if libvulkan was found.
void vkGetPhysicalDeviceFeatures2(VkPhysicalDevice device, VkPhysicalDeviceFeatures2 * features) {
    static PFN_vkGetPhysicalDeviceFeatures2 call;
    if (call == NULL) {
        call = (PFN_vkGetPhysicalDeviceFeatures2) libvulkan("vkGetPhysicalDeviceFeatures2");
    }
    call(device, features);
}

void vkCmdCopyBuffer(VkCommandBuffer commands, VkBuffer from, VkBuffer to, uint32_t count, const VkBufferCopy * regions) {
    static PFN_vkCmdCopyBuffer call;
    if (call == NULL) {
        call = (PFN_vkCmdCopyBuffer) libvulkan("vkCmdCopyBuffer");
    }
    call(commands, from, to, count, regions);
}
