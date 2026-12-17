#!/usr/bin/env python3
"""Write a tiny Master System test program of our own.

The program fills the screen with a checkerboard, changes its two colours
every frame, the first from a frame counter and the buttons held on
controller 1, the second from the buttons alone, scrolls it sideways by one
pixel a frame, moves a sprite across the screen, and plays a square tone
whose pitch follows the same value as the first colour. That is enough for a
frontend test to tell whether picture, sound and input reach the core and
whether two runs with the same input give the same frames.

It also does what a rollback test needs to see. It adds up, over every frame,
the buttons held, how many times it read the video chip's status before the
vertical blank came, the status bits it saw, and a pin of the controller
port it drives itself: a frame run with other inputs, or a state that loads
back a machine a few cycles off, leaves a difference in the work RAM that
lasts. Each frame it drives port A's TH pin as an output, high or low from
the frame counter, and reads it back at the start of the next frame, before
it drives it again. Two sprites near the top overlap, and their tile changes
every frame between solid and empty: the video chip flags their collision on
the frames where it is solid, and the program counts the flag. Once its frame
counter reaches 128 it also plays a tone on the FM chip (the YM2413 of the
Japanese console and of the FM unit), which it leaves alone until then:
whether the chip has been written yet is part of the machine.

The program takes no interrupt: it waits for each vertical blank by reading
the video chip's status, and works in the blank. The Pause button reaches the
processor as its non-maskable interrupt (NMI), which the program counts;
Pause is an input like the others here. The FM chip is written with no pause
between the writes, which an emulator does not need and the real chip does.

With --game-gear the image is for the Game Gear: the header says so, the
colours take the Game Gear's two bytes each, Start is read from port $00,
and there is no FM chip. The Game Gear shows the middle 160 x 144 pixels of
the picture the video chip draws, so the two sprites near the top are drawn
in lines the screen does not show, where the chip still draws sprites and
flags their collisions.

It is a 32 KiB cartridge image with the standard header at $7FF0 and no
bank switching, assembled by the few lines below, so the tests need no game
of anyone else's.

usage: make_sms_testrom.py <output.sms> [--game-gear]

SPDX-License-Identifier: MIT
"""
import sys

ROM_SIZE = 0x8000   # 32 KiB: the cartridge fills $0000-$7FFF
START = 0x0080      # the program, after the interrupt entries
NMI_ENTRY = 0x0066  # where the Z80 goes on its NMI: the Pause button
IRQ_ENTRY = 0x0038  # where it goes on an interrupt in mode 1, which it never takes

# The ports and the addresses of work RAM the program reads and writes, by
# name. The hardware's own names are in the comments.
NAMES = {
    'GG_START': 0x00,       # Game Gear only: bit 7 is the Start button, 0 while held
    'IO_CONTROL': 0x3F,     # the controller ports' TH and TR pins: bits 0-3 their direction (1 input), bits 4-7 the level they drive
    'PSG': 0x7F,            # the square wave sound chip (an SN76489)
    'VIDEO_DATA': 0xBE,     # the video chip's (VDP's) data port
    'VIDEO_CONTROL': 0xBF,  # its control port: registers and addresses are written here, the status read
    'PORT_A': 0xDC,         # controller 1's Up Down Left Right 1 2 in bits 0 to 5, 0 while held
    'PORT_B': 0xDD,         # bit 6: port A's TH pin
    'FM_ADDRESS': 0xF0,     # the FM chip's (YM2413's) register number
    'FM_DATA': 0xF1,        # the value for it
    'FM_CONTROL': 0xF2,     # bit 0 turns the FM chip's sound on, on the Japanese console
    'FRAMES': 0xC000,       # the frame counter
    'BUTTONS': 0xC001,      # the buttons held, 1 each: Up Down Left Right 1 2 in bits 0 to 5, Pause (or Start) in bit 7
    'PAUSES': 0xC002,       # how many times Pause was pressed: its NMIs
    'FM_ON': 0xC003,        # 1 once the FM chip plays
    'TOTAL': 0xC004,        # a word: what the program adds up each frame, as above
}

# The video chip's registers, in the order they are written, from register 0.
VIDEO_REGISTERS = [
    0x24,  # 0: mode 4 (the Master System's own), no line interrupt, the leftmost column blank, the whole screen scrolls
    0x00,  # 1: display off, no frame interrupt, sprites of 8 x 8
    0xFF,  # 2: the name table at $3800
    0xFF,  # 3: unused in mode 4: all ones
    0xFF,  # 4: unused in mode 4: all ones
    0xFF,  # 5: the sprite table at $3F00
    0xFB,  # 6: sprite tiles from $0000
    0x00,  # 7: the border takes colour 0 of the sprites' palette
    0x00,  # 8: no scroll across
    0x00,  # 9: no scroll down
    0xFF,  # 10: the line counter (its interrupt is off)
]
DISPLAY_ON = 0x40   # register 1: the display on, the rest as above

NAME_TABLE = 0x3800   # 32 x 28 cells of a word: the tile's number, then its flags
SPRITE_Y = 0x3F00     # the sprites' Y positions, a byte each; $D0 ends the list
SPRITE_XN = 0x3F80    # their X position and tile, two bytes each
CHECKERBOARD_TILE = 1
SPRITE_TILE = 2

# A tile of mode 4 is eight rows of four bytes, one bit of the colour's
# number each, the leftmost pixel in bit 7. The checkerboard's upper rows are
# four pixels of colour 1 and four of colour 2, the lower rows the other way
# round: tile after tile, a checkerboard of squares of four pixels.
CHECKERBOARD = [0xF0, 0x0F, 0x00, 0x00] * 4 + [0x0F, 0xF0, 0x00, 0x00] * 4
SOLID = [0xFF, 0xFF, 0x00, 0x00] * 8   # every pixel colour 3 (of the sprites' palette); each frame then writes it solid or empty

# The sprites: Y (the sprite shows from the line after it), X, tile. The
# first moves across the screen; the next two overlap. $D0 ends the list.
SPRITES = [(95, 0, SPRITE_TILE), (3, 100, SPRITE_TILE), (3, 104, SPRITE_TILE)]

# The square wave chip at start: every channel silent, then channel 0 at a
# period of 256, 4 dB below full volume. A byte with bit 7 set chooses a
# channel and what to change; a byte without it carries the period's six
# high bits.
PSG_START = [0x9F, 0xBF, 0xDF, 0xFF, 0x80, 0x10, 0x92]

# The FM chip, once the frame counter reaches FM_START_FRAME: channel 0
# plays the organ (instrument 8) at volume 3 (0 is the loudest), keyed on, at
# block 4 and an F-number of $1xx, 388 to 775 Hz; each frame the program
# writes the F-number's low eight bits, which changes the pitch of the note
# already playing.
FM_START = [(0x30, 0x83), (0x10, 0x22), (0x20, 0x19)]
FM_START_FRAME = 128

# How the registers are numbered in an opcode.
REGISTERS = {name: n for n, name in enumerate(['b', 'c', 'd', 'e', 'h', 'l', '(hl)', 'a'])}
PAIRS = {'bc': 0, 'de': 1, 'hl': 2, 'sp': 3}
STACK_PAIRS = {'bc': 0, 'de': 1, 'hl': 2, 'af': 3}
CONDITIONS = {'nz': 0, 'z': 1, 'nc': 2, 'c': 3}
ARITHMETIC = {'add': 0, 'adc': 1, 'sub': 2, 'sbc': 3, 'and': 4, 'xor': 5, 'or': 6, 'cp': 7}
IMPLIED = {
    'nop': [0x00], 'rlca': [0x07], 'rrca': [0x0F], 'rla': [0x17], 'rra': [0x1F], 'cpl': [0x2F],
    'di': [0xF3], 'ei': [0xFB], 'ret': [0xC9],
    'retn': [0xED, 0x45], 'reti': [0xED, 0x4D], 'ldir': [0xED, 0xB0], 'otir': [0xED, 0xB3],
}


class Assembler:
    """Just enough Z80 for this file, one instruction a line written the
    usual way: the registers by name, '$' before a hex number, a name of
    NAMES or a label where a number goes, and '(...)' around an address or
    a port."""

    def __init__(self):
        self.code = bytearray()
        self.labels = {}
        self.fixups = []  # (offset, label, kind): an address of two bytes, or a jump's distance

    def here(self):
        return len(self.code)

    def label(self, name):
        assert name not in self.labels, name
        self.labels[name] = self.here()

    def at(self, address):
        """Goes on at an address further on; the bytes skipped stay zero."""
        assert self.here() <= address
        self.code.extend(bytes(address - self.here()))

    def emit(self, *values):
        self.code.extend(values)

    @staticmethod
    def number(text):
        if text in NAMES:
            return NAMES[text]
        return int(text[1:], 16) if text.startswith('$') else int(text)

    def operand(self, text):
        """An operand: ('register', n), ('pair', name), ('address', value),
        ('number', value) or ('label', name)."""
        if text in REGISTERS:
            return 'register', REGISTERS[text]
        if text in PAIRS or text == 'af':
            return 'pair', text
        if text.startswith('('):
            return 'address', self.number(text[1:-1])
        if text in NAMES or text[0] == '$' or text[0].isdigit():
            return 'number', self.number(text)
        return 'label', text

    def word(self, kind, value):
        """Two bytes of an address or a number, or a label's address to fill in."""
        if kind == 'label':
            self.fixups.append((len(self.code), value, 'address'))
            self.emit(0, 0)
        else:
            self.emit(value & 0xFF, value >> 8)

    def jump(self, opcode, target):
        """A jump of one byte of distance, counted from the next instruction."""
        self.emit(opcode)
        self.fixups.append((len(self.code), target, 'relative'))
        self.emit(0)

    def __call__(self, line):
        """Assembles one instruction, such as 'ld a,(FRAMES)' or 'jr nc,poll'."""
        name, _, rest = line.partition(' ')
        args = [arg.strip() for arg in rest.split(',')] if rest.strip() else []
        if name in IMPLIED and not args:
            self.emit(*IMPLIED[name])
            return
        # A condition comes first in a jump; 'c' is then a condition, not a register.
        if name in ('jr', 'jp') and len(args) == 2:
            condition = CONDITIONS[args[0]]
            if name == 'jr':
                self.jump(0x20 + 8 * condition, args[1])
            else:
                self.emit(0xC2 + 8 * condition)
                self.word(*self.operand(args[1]))
            return
        kinds = [self.operand(arg) for arg in args]
        kind = [k for k, _ in kinds]
        value = [v for _, v in kinds]
        if name == 'jr':
            self.jump(0x18, args[0])
        elif name == 'djnz':
            self.jump(0x10, args[0])
        elif name in ('jp', 'call'):
            self.emit(0xC3 if name == 'jp' else 0xCD)
            self.word(*kinds[0])
        elif name == 'im' and value == [1]:
            self.emit(0xED, 0x56)
        elif name == 'ld' and kind == ['register', 'register']:
            assert value != [6, 6], line
            self.emit(0x40 + 8 * value[0] + value[1])
        elif name == 'ld' and kind == ['register', 'number']:
            self.emit(0x06 + 8 * value[0], value[1] & 0xFF)
        elif name == 'ld' and kind[0] == 'pair' and kind[1] in ('number', 'label'):
            self.emit(0x01 + 16 * PAIRS[value[0]])
            self.word(*kinds[1])
        elif name == 'ld' and kinds == [('register', 7), ('address', value[1])]:
            self.emit(0x3A, *value[1].to_bytes(2, 'little'))
        elif name == 'ld' and kinds == [('address', value[0]), ('register', 7)]:
            self.emit(0x32, *value[0].to_bytes(2, 'little'))
        elif name == 'ld' and kinds == [('pair', 'hl'), ('address', value[1])]:
            self.emit(0x2A, *value[1].to_bytes(2, 'little'))
        elif name == 'ld' and kinds == [('address', value[0]), ('pair', 'hl')]:
            self.emit(0x22, *value[0].to_bytes(2, 'little'))
        elif name == 'add' and kinds[0] == ('pair', 'hl') and kind[1] == 'pair':
            self.emit(0x09 + 16 * PAIRS[value[1]])
        elif name in ARITHMETIC and kinds[-1][0] in ('register', 'number') and kinds[:-1] in ([], [('register', 7)]):
            # with A, which 'add', 'adc' and 'sbc' name and the others leave out
            if kind[-1] == 'register':
                self.emit(0x80 + 8 * ARITHMETIC[name] + value[-1])
            else:
                self.emit(0xC6 + 8 * ARITHMETIC[name], value[-1] & 0xFF)
        elif name in ('inc', 'dec') and kind == ['register']:
            self.emit((0x04 if name == 'inc' else 0x05) + 8 * value[0])
        elif name in ('inc', 'dec') and kind == ['pair']:
            self.emit((0x03 if name == 'inc' else 0x0B) + 16 * PAIRS[value[0]])
        elif name in ('push', 'pop') and kind == ['pair']:
            self.emit((0xC5 if name == 'push' else 0xC1) + 16 * STACK_PAIRS[value[0]])
        elif name == 'out' and kind == ['address', 'register'] and value[1] == 7:
            self.emit(0xD3, value[0])
        elif name == 'in' and kind == ['register', 'address'] and value[0] == 7:
            self.emit(0xDB, value[1])
        else:
            raise ValueError(f'not in this assembler: {line}')

    def link(self):
        for offset, name, kind in self.fixups:
            target = self.labels[name]
            if kind == 'address':
                self.code[offset:offset + 2] = target.to_bytes(2, 'little')
            else:
                distance = target - (offset + 1)
                assert -128 <= distance <= 127, name
                self.code[offset] = distance & 0xFF
        return bytes(self.code)


def program(game_gear):
    a = Assembler()

    def video_address(address, command=0x40):
        """Where the next bytes to the data port go: an address in video
        memory to write ($40 in the second byte), or a colour ($C0)."""
        a(f'ld a,${address & 0xFF:02X}')
        a('out (VIDEO_CONTROL),a')
        a(f'ld a,${command | address >> 8:02X}')
        a('out (VIDEO_CONTROL),a')

    def send(label, port, count):
        """Bytes of the cartridge, from a label on, to a port."""
        a(f'ld hl,{label}')
        a(f'ld b,{count}')
        a(f'ld c,{port}')
        a('otir')

    # As the Z80 starts, its interrupts are off, and the program keeps them
    # so; the entries below are where they would go.
    a('di')
    a('im 1')
    a('jp start')
    a.at(IRQ_ENTRY)
    a('reti')

    # The Pause button: the NMI, counted.
    a.at(NMI_ENTRY)
    a('push af')
    a('ld a,(PAUSES)')
    a('inc a')
    a('ld (PAUSES),a')
    a('pop af')
    a('retn')

    a.at(START)
    a.label('start')
    a('ld sp,$DFF0')

    # The 8 KiB of work RAM to zero, the stack's bytes among them.
    a('ld hl,$C000')
    a('ld de,$C001')
    a('ld bc,$1FFF')
    a('ld (hl),0')
    a('ldir')

    # The video chip. A read of its status forgets a control word half
    # written; then its registers, two bytes each: the value, then $80 and
    # the register's number.
    a('in a,(VIDEO_CONTROL)')
    send('video_registers', 'VIDEO_CONTROL', 2 * len(VIDEO_REGISTERS))

    # All of its 16 KiB to zero. The sprite table left at zero holds 64
    # sprites at the top left, but its first bytes are written below.
    video_address(0x0000)
    a('ld bc,$4000')
    a.label('clear_video')
    a('xor a')
    a('out (VIDEO_DATA),a')
    a('dec bc')
    a('ld a,b')
    a('or c')
    a('jr nz,clear_video')

    # The two tiles, one after the other from tile 1.
    video_address(CHECKERBOARD_TILE * 32)
    send('tiles', 'VIDEO_DATA', 64)

    # Every cell of the name table: the checkerboard, palette 0, not flipped.
    video_address(NAME_TABLE)
    a('ld bc,896')
    a.label('fill_names')
    a(f'ld a,{CHECKERBOARD_TILE}')
    a('out (VIDEO_DATA),a')
    a('xor a')
    a('out (VIDEO_DATA),a')
    a('dec bc')
    a('ld a,b')
    a('or c')
    a('jr nz,fill_names')

    # The sprites: their Y positions, then their X positions and tiles.
    video_address(SPRITE_Y)
    send('sprite_y', 'VIDEO_DATA', len(SPRITES) + 1)
    video_address(SPRITE_XN)
    send('sprite_xn', 'VIDEO_DATA', 2 * len(SPRITES))

    # The colours that do not change: every one to black, then the sprites'
    # colour 3 to white.
    video_address(0x00, 0xC0)
    a('ld b,64' if game_gear else 'ld b,32')
    a('xor a')
    a.label('clear_colours')
    a('out (VIDEO_DATA),a')
    a('djnz clear_colours')
    if game_gear:
        # A Game Gear colour is two bytes: GGGG RRRR, then 0000 BBBB.
        video_address(2 * 19, 0xC0)
        a('ld a,$FF')
        a('out (VIDEO_DATA),a')
        a('ld a,$0F')
        a('out (VIDEO_DATA),a')
    else:
        # A Master System colour is one byte: 00 BB GG RR.
        video_address(19, 0xC0)
        a('ld a,$3F')
        a('out (VIDEO_DATA),a')

    send('psg_start', 'PSG', len(PSG_START))

    a(f'ld a,${DISPLAY_ON:02X}')
    a('out (VIDEO_CONTROL),a')
    a('ld a,$81')
    a('out (VIDEO_CONTROL),a')

    # Once a frame. Bit 7 of the status is set when the vertical blank
    # starts, and cleared by the read that sees it: the program reads the
    # status until it is set, counting the reads in DE and gathering in C
    # the other bits it sees (bit 5: two sprites collided; bit 6: more than
    # eight sprites on a line).
    a.label('frame')
    a('ld de,0')
    a('ld c,0')
    a.label('poll')
    a('inc de')
    a('in a,(VIDEO_CONTROL)')
    a('ld b,a')
    a('or c')
    a('ld c,a')
    a('ld a,b')
    a('rla')
    a('jr nc,poll')

    # The vertical blank. Into the total: the reads, and the status bits.
    a('ld hl,(TOTAL)')
    a('add hl,de')
    a('ld a,c')
    a('and $60')
    a('ld e,a')
    a('ld d,0')
    a('add hl,de')

    # Port A's TH pin, as the program drove it last frame: bit 6 of PORT_B.
    a('in a,(PORT_B)')
    a('and $40')
    a('ld e,a')
    a('add hl,de')

    # The buttons: 0 while held, turned over. Pause (or Start) in bit 7.
    a('in a,(PORT_A)')
    a('cpl')
    a('and $3F')
    a('ld b,a')
    if game_gear:
        a('in a,(GG_START)')
        a('cpl')
        a('and $80')
    else:
        a('ld a,(PAUSES)')   # bit 7 turns over at each press
        a('rrca')
        a('and $80')
    a('or b')
    a('ld (BUTTONS),a')
    a('ld e,a')
    a('add hl,de')
    a('ld (TOTAL),hl')

    a('ld a,(FRAMES)')
    a('inc a')
    a('ld (FRAMES),a')
    a('xor b')                 # the frame counter, with a bit flipped for each button held
    a('ld c,a')

    # Colour 1 is that value, colour 2 the buttons turned over.
    if game_gear:
        video_address(2, 0xC0)
        for value in ('c', 'b'):
            a(f'ld a,{value}')
            if value == 'b':
                a('cpl')
            a('ld d,a')
            a('out (VIDEO_DATA),a')   # green and red
            a('ld a,d')
            for _ in range(4):
                a('rrca')
            a('and $0F')
            a('out (VIDEO_DATA),a')   # blue
    else:
        video_address(1, 0xC0)
        a('ld a,c')
        a('and $3F')
        a('out (VIDEO_DATA),a')
        a('ld a,b')
        a('cpl')
        a('and $3F')
        a('out (VIDEO_DATA),a')

    # The checkerboard scrolls a pixel a frame; the first sprite moves two.
    a('ld a,(FRAMES)')
    a('out (VIDEO_CONTROL),a')
    a('ld a,$88')
    a('out (VIDEO_CONTROL),a')
    video_address(SPRITE_XN)
    a('ld a,(FRAMES)')
    a('add a,a')
    a('out (VIDEO_DATA),a')

    # The sprites' tile: solid on odd frames, empty on even ones. The two
    # sprites near the top collide on the frames it is solid.
    video_address(SPRITE_TILE * 32)
    a('ld a,(FRAMES)')
    a('rra')
    a('ld a,0')
    a('jr nc,tile_chosen')
    a('ld a,$FF')
    a.label('tile_chosen')
    a('ld b,8')
    a.label('tile_rows')
    a('out (VIDEO_DATA),a')    # the two low bits of each pixel's colour
    a('out (VIDEO_DATA),a')
    a('ld d,a')
    a('xor a')
    a('out (VIDEO_DATA),a')    # the two high bits: 0
    a('out (VIDEO_DATA),a')
    a('ld a,d')
    a('djnz tile_rows')

    # The pitch follows the value of colour 1: a period of 256 to 511, from
    # 437 Hz down to 219 Hz. Its low four bits go with the byte that chooses
    # channel 0, the high six in the byte after.
    a('ld a,c')
    a('and $0F')
    a('or $80')
    a('out (PSG),a')
    a('ld a,c')
    for _ in range(4):
        a('rrca')
    a('and $0F')
    a('or $10')
    a('out (PSG),a')

    if not game_gear:
        # The FM chip, from the frame the counter reaches FM_START_FRAME on.
        a('ld a,(FM_ON)')
        a('or a')
        a('jr nz,fm_pitch')
        a('ld a,(FRAMES)')
        a(f'cp {FM_START_FRAME}')
        a('jr c,fm_done')
        a('ld a,1')
        a('out (FM_CONTROL),a')
        a('ld (FM_ON),a')
        for register, value in FM_START:
            a(f'ld a,${register:02X}')
            a('out (FM_ADDRESS),a')
            a(f'ld a,${value:02X}')
            a('out (FM_DATA),a')
        a.label('fm_pitch')
        a('ld a,$10')               # the F-number's low eight bits: the value of colour 1
        a('out (FM_ADDRESS),a')
        a('ld a,c')
        a('out (FM_DATA),a')
        a.label('fm_done')

    # Port A's TH pin, driven as an output, high on odd frames, low on even
    # ones; its other pins and port B's stay inputs.
    a('ld a,(FRAMES)')
    a('and $01')
    for _ in range(3):
        a('rrca')                   # bit 0 to bit 5: the TH pin's level
    a('or $DD')                     # bit 1 at 0: TH an output; bits 0, 2, 3 at 1: the other pins inputs
    a('out (IO_CONTROL),a')

    # One more read of the status, which the program does not use: a read
    # that comes as the line that starts the blank ends sees bit 7 before
    # the chip sets it for that line, and the chip then sets it again. This
    # read takes the second one, so the program works once a frame.
    a('in a,(VIDEO_CONTROL)')
    a('jp frame')

    a.label('video_registers')
    for register, value in enumerate(VIDEO_REGISTERS):
        a.emit(value, 0x80 | register)
    a.label('tiles')
    a.emit(*CHECKERBOARD, *SOLID)
    a.label('sprite_y')
    a.emit(*[y for y, _, _ in SPRITES], 0xD0)
    a.label('sprite_xn')
    for _, x, tile in SPRITES:
        a.emit(x, tile)
    a.label('psg_start')
    a.emit(*PSG_START)
    return a.link()


def cartridge(game_gear):
    code = program(game_gear)
    assert len(code) <= 0x7FF0
    image = bytearray([0xFF]) * ROM_SIZE
    image[:len(code)] = code
    # The header, in the last 16 bytes of the first 32 KiB: the text the
    # console's start-up program looks for, two unused bytes, the checksum,
    # the product code and version (none: zero), and in the last byte the
    # region (high four bits: 4 a Master System outside Japan, 7 a Game Gear
    # outside Japan) and the size the checksum covers (low four bits: $C,
    # 32 KiB, the header excluded).
    image[0x7FF0:0x7FF8] = b'TMR SEGA'
    image[0x7FF8:0x7FFA] = b'\x00\x00'
    image[0x7FFC:0x7FFF] = b'\x00\x00\x00'
    image[0x7FFF] = (0x7 if game_gear else 0x4) << 4 | 0xC
    checksum = sum(image[:0x7FF0]) & 0xFFFF
    image[0x7FFA:0x7FFC] = checksum.to_bytes(2, 'little')
    return bytes(image)


def main():
    args = sys.argv[1:]
    game_gear = '--game-gear' in args
    paths = [arg for arg in args if not arg.startswith('--')]
    if len(paths) != 1 or len(args) - len(paths) > 1 or (len(args) > 1 and not game_gear):
        sys.exit(__doc__)
    with open(paths[0], 'wb') as handle:
        handle.write(cartridge(game_gear))


if __name__ == '__main__':
    main()
