#!/usr/bin/env python3
"""Write a tiny WonderSwan Color test program of our own.

The program fills the screen with a checkerboard, changes its two colours
every frame from a frame counter and from the buttons held, and plays a
square tone on sound channel 1 whose pitch follows the same two values. That
is enough for a frontend test to tell whether picture, sound and input reach
the core and whether two runs with the same input give the same frames.

It is a 64 KiB cartridge image, the smallest Beetle WonderSwan takes,
assembled by the few lines below, so the tests need no game of anyone
else's. The processor, a NEC V30MZ that runs the instructions of Intel's
80186, starts 16 bytes from the end of the cartridge, where a far jump leads
to the program; the last ten bytes describe the cartridge. The program takes
no interrupt: it waits for each vertical blank by reading the line the
screen is drawing.

It draws in colour, so it is a WonderSwan Color program: a colour there has
12 bits, enough for each of the console's 11 buttons to change its own bit,
where the original WonderSwan has 16 shades of grey. Beetle WonderSwan runs
every game on a WonderSwan Color.

usage: make_ws_testrom.py <output.wsc>

SPDX-License-Identifier: MIT
"""
import sys

ROM_SIZE = 0x10000  # one bank of 64 KiB
SEGMENT = 0xF000    # where the processor sees the cartridge's last 64 KiB: here, all of it
CODE = 0x0000       # the program starts at the first byte of the image

# The ports and addresses the program uses, by name. Where the WSTech
# document gives a port a name, the comment quotes it.
NAMES = {
    # Ports.
    'DISPLAY': 0x00,         # "display control": bit 0 the background layer, bit 1 the foreground, bit 2 the sprites
    'LINE': 0x02,            # "current line", 0 to 158; from 144 on, the vertical blank
    'MAP_BASE': 0x07,        # where the background's map is, in the low bits, and the foreground's, in the high ones, in steps of 2 KiB
    'SCROLL': 0x10,          # "background layer X scroll register"; Y is at $11
    'VIDEO_MODE': 0x60,      # "video mode": colour or grey, and how many colours a tile has
    'TONE_PITCH': 0x80,      # "audio 1 freq", 11 bits in $80 and $81
    'TONE_VOLUME': 0x88,     # "audio 1 volume": left in the high four bits, right in the low four
    'WAVE_BASE': 0x8F,       # "sample location": where the four channels' waveforms are, in steps of 64 bytes
    'SOUND_CHANNELS': 0x90,  # "audio control": a bit to switch each channel on, and their special modes
    'SOUND_OUTPUT': 0x91,    # "audio output"
    'KEYPAD': 0xB5,          # "controls": bits 4-6 choose a group of four buttons, bits 0-3 read it, 1 while held
    # Addresses in the internal RAM, at segment 0.
    'FRAMES': 0x0400,        # the frame counter, a word
    'BUTTONS': 0x0402,       # the buttons held, a word: 0 0 0 0 B A Start 0 Y4 Y3 Y2 Y1 X4 X3 X2 X1
    'MAP': 0x0800,           # the background map: 32 by 32 words
    'WAVE': 0x1000,          # the four channels' waveforms, 16 bytes each; channel 1's first
    'TILE1': 0x2010,         # tile 1, 16 bytes; the tiles of four colours start at $2000
    'COLOUR1': 0xFE02,       # colour 1 of palette 0; the colour palettes start at $FE00
    'COLOUR2': 0xFE04,       # colour 2 of palette 0
}

# The line on which the program reads the buttons and sets the colours and
# the pitch. Beetle WonderSwan ends each frontend frame after line 144 and
# sets the next frame's buttons as line 145 starts, while its line counter
# already shows 145 for the last few cycles of the frame before. Line 146 is
# the first after the new buttons are in, and comes before line 0, so the
# buttons of a frame change the picture drawn in that frame.
READ_LINE = 146

# Channel 1 plays 3072000 / (32 x (2048 - pitch)) Hz. The pitch is this plus
# a byte, from 250 Hz at $680 to 744 Hz at $77F.
PITCH_BASE = 0x680

# How the operands of an instruction are numbered in its encoding.
BYTE_REGISTERS = {'al': 0, 'cl': 1, 'dl': 2, 'bl': 3, 'ah': 4, 'ch': 5, 'dh': 6, 'bh': 7}
WORD_REGISTERS = {'ax': 0, 'cx': 1, 'dx': 2, 'bx': 3, 'sp': 4, 'bp': 5, 'si': 6, 'di': 7}
SEGMENT_REGISTERS = {'es': 0, 'cs': 1, 'ss': 2, 'ds': 3}
ARITHMETIC = {'add': 0x00, 'or': 0x08, 'and': 0x20, 'xor': 0x30, 'cmp': 0x38}
ALONE = {'cli': [0xFA], 'cld': [0xFC], 'nop': [0x90], 'rep stosw': [0xF3, 0xAB]}
JUMPS = {'jmp': 0xEB, 'jae': 0x73, 'jne': 0x75}


class Assembler:
    """Just enough of the V30MZ for this file, one instruction a line written
    the usual way for Intel's processors, the destination first: moves of
    numbers, of registers, to the segment registers and between a register
    and an address in brackets; arithmetic on two registers, or on AL or AX
    and a number; IN and OUT with a port number; SHL by a number, NOT, INC of
    a word in memory, REP STOSW, and short jumps to labels."""

    def __init__(self):
        self.code = bytearray()
        self.labels = {}
        self.fixups = []  # (offset of a jump's distance byte, label)

    def here(self):
        return CODE + len(self.code)

    def label(self, name):
        assert name not in self.labels, name
        self.labels[name] = self.here()

    def emit(self, *values):
        self.code.extend(values)

    @staticmethod
    def number(text):
        if text in NAMES:
            return NAMES[text]
        return int(text[1:], 16) if text.startswith('$') else int(text)

    def byte(self, text):
        value = self.number(text)
        assert 0 <= value <= 0xFF, text
        self.emit(value)

    def word(self, text):
        value = self.number(text)
        assert 0 <= value <= 0xFFFF, text
        self.emit(value & 0xFF, value >> 8)

    @staticmethod
    def between(reg, rm):
        """The byte that names two registers: mode 3, then the register
        field, then the other operand."""
        return 0xC0 | reg << 3 | rm

    def at(self, reg, operand):
        """The bytes that name a register and an address written in brackets:
        mode 0 with operand 6, a 16-bit address in the data segment."""
        self.emit(0x06 | reg << 3)
        self.word(operand.removeprefix('word ').strip('[]'))

    def __call__(self, line):
        """Assembles one instruction, such as 'out KEYPAD,al' or 'jne blank'."""
        if line in ALONE:
            self.emit(*ALONE[line])
            return
        name, _, rest = line.partition(' ')
        args = [arg.strip() for arg in rest.split(',')] if rest.strip() else []
        if name in JUMPS:
            # A distance of one byte, counted from the next instruction.
            self.emit(JUMPS[name], 0)
            self.fixups.append((len(self.code) - 1, args[0]))
        elif name == 'mov':
            self.move(*args)
        elif name in ARITHMETIC:
            base = ARITHMETIC[name]
            to, source = args
            if to == 'al' and source not in BYTE_REGISTERS:
                self.emit(base + 4)
                self.byte(source)
            elif to == 'ax' and source not in WORD_REGISTERS:
                self.emit(base + 5)
                self.word(source)
            elif to in BYTE_REGISTERS:
                self.emit(base, self.between(BYTE_REGISTERS[source], BYTE_REGISTERS[to]))
            else:
                self.emit(base + 1, self.between(WORD_REGISTERS[source], WORD_REGISTERS[to]))
        elif name == 'in' and args[0] == 'al':
            self.emit(0xE4)
            self.byte(args[1])
        elif name == 'out' and args[1] in ('al', 'ax'):
            self.emit(0xE6 if args[1] == 'al' else 0xE7)  # AX: the port and the next, low byte first
            self.byte(args[0])
        elif name == 'shl':
            self.emit(0xC0, self.between(4, BYTE_REGISTERS[args[0]]))
            self.byte(args[1])
        elif name == 'not':
            self.emit(0xF7, self.between(2, WORD_REGISTERS[args[0]]))
        elif name == 'inc' and args[0].startswith('word ['):
            self.emit(0xFF)
            self.at(0, args[0])
        else:
            raise ValueError(f'not in this assembler: {line}')

    def move(self, to, source):
        if to in SEGMENT_REGISTERS:
            self.emit(0x8E, self.between(SEGMENT_REGISTERS[to], WORD_REGISTERS[source]))
        elif to.startswith('['):
            self.emit(0x89)
            self.at(WORD_REGISTERS[source], to)
        elif source.startswith('['):
            self.emit(0x8B)
            self.at(WORD_REGISTERS[to], source)
        elif to in BYTE_REGISTERS and source in BYTE_REGISTERS:
            self.emit(0x88, self.between(BYTE_REGISTERS[source], BYTE_REGISTERS[to]))
        elif to in WORD_REGISTERS and source in WORD_REGISTERS:
            self.emit(0x89, self.between(WORD_REGISTERS[source], WORD_REGISTERS[to]))
        elif to in BYTE_REGISTERS:
            self.emit(0xB0 + BYTE_REGISTERS[to])
            self.byte(source)
        else:
            self.emit(0xB8 + WORD_REGISTERS[to])
            self.word(source)

    def link(self):
        for offset, name in self.fixups:
            distance = self.labels[name] - (CODE + offset + 1)
            assert -128 <= distance <= 127, name
            self.code[offset] = distance & 0xFF
        return bytes(self.code)


def program():
    a = Assembler()

    a('cli')          # no interrupt is ever taken
    a('cld')          # REP STOSW moves up through memory
    a('xor ax,ax')
    a('mov ds,ax')    # the program's data is in the internal RAM, segment 0
    a('mov es,ax')    # and REP STOSW writes there too

    # Colour, with tiles of four colours, two bits a pixel. Beetle
    # WonderSwan draws in colour when any of bits 5 to 7 is set, and reads
    # tiles of sixteen colours when bits 6 and 7 both are: $80 is bit 7
    # alone.
    a('mov al,$80')
    a('out VIDEO_MODE,al')

    # Tile 1: eight rows of two bytes, the first the low bit of each pixel's
    # colour and the second its high bit, the leftmost pixel in bit 7. The
    # upper rows are four pixels of colour 1 and four of colour 2, the lower
    # rows the other way round: tile after tile, a checkerboard of 4-pixel
    # squares.
    a('mov di,TILE1')
    for row in (0x0FF0, 0xF00F):
        a(f'mov ax,${row:04X}')
        a('mov cx,4')
        a('rep stosw')

    # The background map: all its 32 by 32 cells show tile 1 in palette 0,
    # unflipped. The screen shows 224 by 144 pixels of it, from its top left
    # corner.
    a('mov di,MAP')
    a('mov ax,1')
    a('mov cx,$400')
    a('rep stosw')
    a(f'mov al,${NAMES["MAP"] >> 11:02X}')
    a('out MAP_BASE,al')
    a('xor ax,ax')
    a('out SCROLL,ax')   # across and down
    a('mov al,1')
    a('out DISPLAY,al')  # the background alone: no foreground, no sprites

    # Channel 1's waveform: 32 samples of four bits, two a byte, the first in
    # the low four bits. Sixteen at 15 and sixteen at 0 make a square wave.
    a('mov di,WAVE')
    a('mov ax,$FFFF')
    a('mov cx,4')
    a('rep stosw')
    a('xor ax,ax')
    a('mov cx,4')
    a('rep stosw')
    a(f'mov al,${NAMES["WAVE"] >> 6:02X}')
    a('out WAVE_BASE,al')
    a(f'mov ax,${PITCH_BASE:04X}')
    a('out TONE_PITCH,ax')
    a('mov al,$FF')
    a('out TONE_VOLUME,al')     # full volume, left and right
    a('mov al,$09')
    a('out SOUND_OUTPUT,al')    # bit 0 "mono", bit 3 "external stereo"; Beetle WonderSwan mixes the channels whatever this holds
    a('mov al,1')
    a('out SOUND_CHANNELS,al')  # channel 1 on, the others off: it plays from now on

    a('xor ax,ax')
    a('mov [FRAMES],ax')        # the frame counter starts at 0

    # Once a frame, on READ_LINE: first the picture starts to be drawn,
    # then the vertical blank comes round to that line.
    a.label('frame')
    a.label('drawing')
    a('in al,LINE')
    a('cmp al,144')
    a('jae drawing')
    a.label('blank')
    a('in al,LINE')
    a(f'cmp al,{READ_LINE}')
    a('jne blank')

    # The buttons, in three groups of four. $20 chooses the X buttons, X1 to
    # X4 (up, right, down, left) in bits 0 to 3; $10 the Y buttons, the same
    # way; $40 Start, A and B in bits 1 to 3. A held button reads 1. The
    # console needs a moment between choosing a group and reading it.
    a('mov al,$20')
    a('out KEYPAD,al')
    a('nop')
    a('nop')
    a('in al,KEYPAD')
    a('and al,$0F')
    a('mov bl,al')
    a('mov al,$10')
    a('out KEYPAD,al')
    a('nop')
    a('nop')
    a('in al,KEYPAD')
    a('shl al,4')     # the Y buttons to bits 4 to 7; the group's own bit goes out of the byte
    a('or bl,al')
    a('mov al,$40')
    a('out KEYPAD,al')
    a('nop')
    a('nop')
    a('in al,KEYPAD')
    a('and al,$0F')
    a('mov bh,al')    # Start A B to bits 9 to 11
    a('mov [BUTTONS],bx')
    a('inc word [FRAMES]')

    # Colour 1: the frame counter, with a bit flipped for each button held.
    # A colour is ----RRRRGGGGBBBB, its top four bits unused: its blue
    # changes every frame.
    a('mov ax,[FRAMES]')
    a('xor ax,bx')
    a('mov [COLOUR1],ax')

    # The pitch follows the same value, folded to a byte (its high byte
    # flipped into its low byte), which every button flips a bit of. Only the
    # frequency changes, so the waveform goes on unbroken.
    a('xor al,ah')
    a('mov ah,0')
    a(f'add ax,${PITCH_BASE:04X}')
    a('out TONE_PITCH,ax')

    # Colour 2: white, with a bit taken away for each button held.
    a('mov ax,bx')
    a('not ax')
    a('mov [COLOUR2],ax')
    a('jmp frame')

    return a.link()


def footer():
    """The last 16 bytes of the cartridge: where the processor starts, then
    the ten bytes that describe the cartridge, as the WSTech document lists
    them. Beetle WonderSwan reads the save byte, and three others to know one
    game it patches. The checksum is set later."""
    data = bytearray(16)
    data[0:5] = bytes([0xEA]) + CODE.to_bytes(2, 'little') + SEGMENT.to_bytes(2, 'little')  # jmp far SEGMENT:CODE
    # Byte 5 stays zero.
    data[6] = 0x00   # developer: none
    data[7] = 0x01   # the system it needs: a WonderSwan Color
    data[8] = 0x00   # the cartridge's number
    data[9] = 0x00   # its version
    data[10] = 0x00  # ROM size: the document lists no code this small; Beetle WonderSwan takes the size of the file
    data[11] = 0x00  # save memory: none, neither SRAM nor EEPROM
    data[12] = 0x04  # bit 0 clear, the console held level; bit 2 set, as the document says it always is
    data[13] = 0x00  # no clock (Beetle WonderSwan runs one for every cartridge all the same)
    return bytes(data)


def cartridge():
    code = program()
    image = bytearray([0xFF]) * ROM_SIZE
    assert CODE + len(code) <= ROM_SIZE - 16
    image[CODE:CODE + len(code)] = code
    image[ROM_SIZE - 16:] = footer()
    # The checksum: the sum of all bytes but its own two, low byte first.
    total = sum(image[:-2]) & 0xFFFF
    image[-2:] = total.to_bytes(2, 'little')
    return bytes(image)


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    with open(sys.argv[1], 'wb') as handle:
        handle.write(cartridge())


if __name__ == '__main__':
    main()
