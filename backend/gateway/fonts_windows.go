package gateway

import (
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var createFontFactory = windows.NewLazySystemDLL("dwrite.dll").NewProc("DWriteCreateFactory")

type fontFactory struct {
	vtable *struct {
		queryInterface, addRef, release uintptr
		getSystemFontCollection         uintptr
	}
}

type fontCollection struct {
	vtable *struct {
		queryInterface, addRef, release uintptr
		getFamilyCount, getFamily       uintptr
	}
}

type fontFamily struct {
	vtable *struct {
		queryInterface, addRef, release  uintptr
		getCollection, getCount, getFont uintptr
		getFamilyNames                   uintptr
	}
}

type localizedFontNames struct {
	vtable *struct {
		queryInterface, addRef, release    uintptr
		getCount, findLocaleName           uintptr
		getLocaleNameLength, getLocaleName uintptr
		getStringLength, getString         uintptr
	}
}

// InstalledFonts returns one name per family in the Windows font collection.
func (w *Desktop) InstalledFonts() []string {
	names := []string{}
	iid := windows.GUID{Data1: 0xb859ee5a, Data2: 0xd838, Data3: 0x4b5b, Data4: [8]byte{0xa2, 0xe8, 0x1a, 0xdc, 0x7d, 0x93, 0xdb, 0x48}}
	var factory *fontFactory
	result, _, _ := createFontFactory.Call(0, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&factory)))
	if int32(result) < 0 || factory == nil {
		return names
	}
	defer syscall.SyscallN(factory.vtable.release, uintptr(unsafe.Pointer(factory)))

	var collection *fontCollection
	result, _, _ = syscall.SyscallN(factory.vtable.getSystemFontCollection, uintptr(unsafe.Pointer(factory)), uintptr(unsafe.Pointer(&collection)), 1)
	if int32(result) < 0 || collection == nil {
		return names
	}
	defer syscall.SyscallN(collection.vtable.release, uintptr(unsafe.Pointer(collection)))

	count, _, _ := syscall.SyscallN(collection.vtable.getFamilyCount, uintptr(unsafe.Pointer(collection)))
	for index := uintptr(0); index < count; index++ {
		var family *fontFamily
		result, _, _ = syscall.SyscallN(collection.vtable.getFamily, uintptr(unsafe.Pointer(collection)), index, uintptr(unsafe.Pointer(&family)))
		if int32(result) < 0 || family == nil {
			continue
		}
		name := family.name()
		syscall.SyscallN(family.vtable.release, uintptr(unsafe.Pointer(family)))
		if name != "" {
			names = append(names, name)
		}
	}
	return names
}

func (family *fontFamily) name() string {
	var names *localizedFontNames
	result, _, _ := syscall.SyscallN(family.vtable.getFamilyNames, uintptr(unsafe.Pointer(family)), uintptr(unsafe.Pointer(&names)))
	if int32(result) < 0 || names == nil {
		return ""
	}
	defer syscall.SyscallN(names.vtable.release, uintptr(unsafe.Pointer(names)))

	// Match the conventional CSS family name when available, otherwise use the first localized name.
	locale := [...]uint16{'e', 'n', '-', 'u', 's', 0}
	var index, exists uint32
	result, _, _ = syscall.SyscallN(names.vtable.findLocaleName, uintptr(unsafe.Pointer(names)), uintptr(unsafe.Pointer(&locale[0])), uintptr(unsafe.Pointer(&index)), uintptr(unsafe.Pointer(&exists)))
	if int32(result) < 0 || exists == 0 {
		index = 0
	}
	var length uint32
	result, _, _ = syscall.SyscallN(names.vtable.getStringLength, uintptr(unsafe.Pointer(names)), uintptr(index), uintptr(unsafe.Pointer(&length)))
	if int32(result) < 0 || length == 0 {
		return ""
	}
	buffer := make([]uint16, length+1)
	result, _, _ = syscall.SyscallN(names.vtable.getString, uintptr(unsafe.Pointer(names)), uintptr(index), uintptr(unsafe.Pointer(&buffer[0])), uintptr(len(buffer)))
	if int32(result) < 0 {
		return ""
	}
	return windows.UTF16ToString(buffer)
}
