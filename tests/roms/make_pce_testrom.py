#!/usr/bin/env python3
"""Write a tiny PC Engine test program of our own.

The program fills the screen with a checkerboard, changes its two colours
every frame from a frame counter and from the buttons held on controller 1,
and plays a continuous tone whose pitch follows the same two values. That is
enough for a frontend test to tell whether picture, sound and input reach the
core and whether two runs with the same input give the same frames.

It is an 8 KiB HuCard image with no header: one bank of HuC6280 code,
assembled by the few lines below, so the tests need no game of anyone else's.
The processor starts with that bank at $E000 and takes its reset vector from
$FFFE. The program takes no interrupt: it waits for each vertical blank by
reading the video chip's status.

usage: make_pce_testrom.py <output.pce>

SPDX-License-Identifier: MIT
"""
import sys

ORIGIN = 0xE000  # where the processor sees the card's first bank when it starts
SIZE = 0x2000    # the whole card: that one bank

# The addresses the program reads and writes, by name. The program maps the
# I/O page at $0000; the HuC6280 keeps its zero page at $2000, where the
# program maps the work RAM, so the variables below are bytes $2000 to $2002.
NAMES = {
    'VIDEO_STATUS': 0x0000,       # read: the video chip's (VDC's) status
    'COLOUR_CONTROL': 0x0400,     # the colour chip (VCE): pixels a line, lines a frame
    'COLOUR_INDEX': 0x0402,       # which colour the next writes reach, its low eight bits
    'COLOUR_INDEX_HIGH': 0x0403,  # and its ninth bit
    'COLOUR_VALUE': 0x0404,       # a colour's low eight bits
    'COLOUR_VALUE_HIGH': 0x0405,  # its ninth bit; a write here moves on to the next colour
    'SOUND_CHANNEL': 0x0800,      # which of the sound chip's (PSG's) six channels the writes below reach
    'SOUND_VOLUME': 0x0801,       # the main volume: left in the high four bits, right in the low four
    'SOUND_PERIOD': 0x0802,       # the channel's period, its low eight bits
    'SOUND_PERIOD_HIGH': 0x0803,  # and its high four bits
    'SOUND_CONTROL': 0x0804,      # the channel on or off, and its volume
    'SOUND_BALANCE': 0x0805,      # the channel's volume on the left and on the right
    'SOUND_WAVE': 0x0806,         # the next of the channel's 32 samples
    'SOUND_LFO': 0x0809,          # whether channel 1 bends channel 0's pitch
    'TIMER_CONTROL': 0x0C01,      # the timer on or off
    'PAD': 0x1000,                # the controller port
    'INTERRUPT_DISABLE': 0x1402,  # one bit for each interrupt line kept from the processor
}
ZERO_PAGE = {
    'FRAMES': 0x00,      # the frame counter
    'BUTTONS': 0x01,     # the buttons held, one bit each: Left Down Right Up Run Select II I
    'DIRECTIONS': 0x02,  # the four directions, on their way to BUTTONS
}

# The video chip's registers, in the order they are written: the number of
# each, then the 16-bit value. Widths and margins count cells of 8 pixels.
VIDEO_REGISTERS = [
    (0x05, 0x0000),  # control: nothing shown yet, no flags, the address moving on by 1 a word
    (0x06, 0x0000),  # no line interrupt
    (0x07, 0x0000),  # the background is not scrolled, across
    (0x08, 0x0000),  # nor down
    (0x09, 0x0000),  # a background map of 32 by 32 cells (it is always at $0000)
    (0x0A, 0x0202),  # a line's sync and the margin before the picture
    (0x0B, 0x041F),  # the picture 32 cells wide (256 pixels), then the rest of the line
    (0x0C, 0x0F02),  # a frame's sync 3 lines long, then 17 lines before the picture
    (0x0D, 0x00EF),  # the picture 240 lines tall
    (0x0E, 0x0004),  # then lines to spare: the colour chip starts the next frame first
    (0x0F, 0x0000),  # no copy of the sprite table, and no interrupt for one
]

# Channel 0's waveform: 32 samples of 5 bits, half high and half low.
SQUARE_WAVE = bytes([0x1F] * 16 + [0x00] * 16)

# The opcode of each instruction for each way its operand is written: 'imp'
# (none, or the accumulator), 'imm' (#value), 'zp' (a name in ZERO_PAGE),
# 'abs' (any other address or a label), 'abx' (the same plus X), 'rel' (a
# branch to a label).
OPCODES = {
    'sei': {'imp': 0x78}, 'cld': {'imp': 0xD8}, 'csh': {'imp': 0xD4},
    'txs': {'imp': 0x9A}, 'clx': {'imp': 0x82}, 'inx': {'imp': 0xE8},
    'dex': {'imp': 0xCA}, 'dey': {'imp': 0x88}, 'nop': {'imp': 0xEA},
    'asl': {'imp': 0x0A}, 'rti': {'imp': 0x40},
    'lda': {'imm': 0xA9, 'zp': 0xA5, 'abs': 0xAD, 'abx': 0xBD},
    'ldx': {'imm': 0xA2},
    'ldy': {'imm': 0xA0},
    'sta': {'zp': 0x85, 'abs': 0x8D},
    'stx': {'abs': 0x8E},
    'stz': {'zp': 0x64, 'abs': 0x9C, 'abx': 0x9E},
    'and': {'imm': 0x29},
    'ora': {'zp': 0x05},
    'eor': {'imm': 0x49, 'zp': 0x45},
    'inc': {'zp': 0xE6},
    'cpx': {'imm': 0xE0},
    'tam': {'imm': 0x53},  # A goes to each of the eight mapping registers whose bit is set in the operand
    'st0': {'imm': 0x03},  # the video chip's register select, written whatever the mapping
    'st1': {'imm': 0x13},  # the chosen register's low byte
    'st2': {'imm': 0x23},  # and its high byte
    'bne': {'rel': 0xD0}, 'beq': {'rel': 0xF0}, 'bpl': {'rel': 0x10}, 'bra': {'rel': 0x80},
}


class Assembler:
    """Just enough HuC6280 for this file, one instruction a line written the
    usual way: no operand, #immediate, a zero page name, an address or a
    label (with ,x), and branches to a label."""

    def __init__(self):
        self.code = bytearray()
        self.labels = {}
        self.fixups = []  # (offset, label, kind)

    def here(self):
        return ORIGIN + len(self.code)

    def label(self, name):
        self.labels[name] = self.here()

    def data(self, values):
        self.code.extend(values)

    @staticmethod
    def number(text):
        return int(text[1:], 16) if text.startswith('$') else int(text)

    def __call__(self, line):
        """Assembles one instruction, such as 'lda #$01' or 'stz $2000,x'."""
        mnemonic, _, operand = line.partition(' ')
        modes = OPCODES[mnemonic]
        if not operand:
            mode, operand_bytes = 'imp', b''
        elif operand.startswith('#'):
            value = self.number(operand[1:])
            assert 0 <= value <= 0xFF, line
            mode, operand_bytes = 'imm', bytes([value])
        elif 'rel' in modes:
            mode, operand_bytes = 'rel', bytes(1)
            self.fixups.append((len(self.code) + 1, operand, 'rel'))
        elif operand in ZERO_PAGE:
            mode, operand_bytes = 'zp', bytes([ZERO_PAGE[operand]])
        else:
            indexed = operand.endswith(',x')
            address = operand[:-2] if indexed else operand
            mode = 'abx' if indexed else 'abs'
            if address in NAMES:
                address = NAMES[address]
            elif address[0] == '$' or address[0].isdigit():
                address = self.number(address)
            else:
                self.fixups.append((len(self.code) + 1, address, 'abs'))
                address = 0
            operand_bytes = address.to_bytes(2, 'little')
        if mode not in modes:
            raise ValueError(f'not in this assembler: {line}')
        self.code.append(modes[mode])
        self.code.extend(operand_bytes)

    def link(self):
        for offset, name, kind in self.fixups:
            target = self.labels[name]
            if kind == 'abs':
                self.code[offset:offset + 2] = target.to_bytes(2, 'little')
            else:
                distance = target - (ORIGIN + offset + 1)
                assert -128 <= distance <= 127, name
                self.code[offset] = distance & 0xFF
        return bytes(self.code)


def program():
    a = Assembler()

    a.label('reset')
    a('sei')                      # no interrupt is ever taken
    a('csh')                      # the processor at full speed
    a('cld')
    # The I/O page at $0000 and the 8 KiB of work RAM at $2000, which holds
    # the zero page ($2000-$20FF) and the stack ($2100-$21FF). The card's
    # bank stays at $E000, where the processor found the reset vector.
    a('lda #$FF')
    a('tam #$01')                 # mapping register 0
    a('lda #$F8')
    a('tam #$02')                 # mapping register 1
    a('ldx #$FF')
    a('txs')
    # The timer stopped, and no interrupt line reaching the processor.
    a('stz TIMER_CONTROL')
    a('lda #$07')
    a('sta INTERRUPT_DISABLE')

    # The zero page and the stack to zero.
    a('clx')
    a.label('clear_ram')
    a('stz $2000,x')
    a('stz $2100,x')
    a('inx')
    a('bne clear_ram')

    # The video chip. ST0 chooses one of its registers, ST1 and ST2 write the
    # register's low and high byte.
    for register, value in VIDEO_REGISTERS:
        a(f'st0 #${register:02X}')
        a(f'st1 #${value & 0xFF:02X}')
        a(f'st2 #${value >> 8:02X}')

    # The background map, at $0000 in video memory: 32 by 32 cells, each
    # showing tile $100 in the first 16 colours. Register 0 holds the address
    # to write; register 2 takes the words, each stored when its high byte is
    # written, the address then moving on.
    a('st0 #$00')
    a('st1 #$00')
    a('st2 #$00')
    a('st0 #$02')
    a('ldy #$04')                 # 4 x 256 words
    a('clx')
    a.label('fill_map')
    a('st1 #$00')
    a('st2 #$01')
    a('inx')
    a('bne fill_map')
    a('dey')
    a('bne fill_map')

    # Tile $100, 16 words at $1000: a checkerboard of colours 1 and 2 in
    # squares of four pixels. Each of the first eight words is a row, with
    # colour bit 0 in its low byte and colour bit 1 in its high byte, the
    # leftmost pixel in bit 7; the last eight hold colour bits 2 and 3 of the
    # same rows, left at zero.
    a('st0 #$00')
    a('st1 #$00')
    a('st2 #$10')
    a('st0 #$02')
    for row in range(16):
        word = (0x0FF0 if row < 4 else 0xF00F) if row < 8 else 0x0000
        a(f'st1 #${word & 0xFF:02X}')
        a(f'st2 #${word >> 8:02X}')

    # The colour chip: 256 pixels a line, 263 lines a frame (59.83 frames a
    # second), in colour. A colour is nine bits, three each of
    # green, red and blue, from the highest. Colour 0 of the background shows
    # where no tile does and colour 0 of the sprites fills the borders: both
    # black. Colours 1 and 2 change every frame.
    a('lda #$04')
    a('sta COLOUR_CONTROL')
    a('stz COLOUR_INDEX')
    a('stz COLOUR_INDEX_HIGH')
    a('stz COLOUR_VALUE')
    a('stz COLOUR_VALUE_HIGH')
    a('stz COLOUR_INDEX')
    a('lda #$01')
    a('sta COLOUR_INDEX_HIGH')    # colour $100
    a('stz COLOUR_VALUE')
    a('stz COLOUR_VALUE_HIGH')

    # The sound chip: the six channels off, channel 1 not bending channel 0,
    # the main volume full on both sides.
    a('ldx #$05')
    a.label('silence')
    a('stx SOUND_CHANNEL')
    a('stz SOUND_CONTROL')
    a('dex')
    a('bpl silence')
    a('stz SOUND_LFO')
    a('lda #$FF')
    a('sta SOUND_VOLUME')

    # Channel 0 (the loop left it chosen) plays a square wave. Its samples go
    # in one after the other while it is off, from sample 0: writing $40 and
    # then $00 to its control brings the position back there.
    a('lda #$40')
    a('sta SOUND_CONTROL')
    a('stz SOUND_CONTROL')
    a('clx')
    a.label('wave')
    a('lda square_wave,x')
    a('sta SOUND_WAVE')
    a('inx')
    a(f'cpx #${len(SQUARE_WAVE):02X}')
    a('bne wave')
    a('lda #$FF')
    a('sta SOUND_BALANCE')        # full on both sides
    a('stz SOUND_PERIOD')
    a('lda #$01')
    a('sta SOUND_PERIOD_HIGH')    # a period of 256 to start with
    a('lda #$9F')
    a('sta SOUND_CONTROL')        # on, at full volume: it plays on until told otherwise

    # The picture on: the background shown, and bit 3 set, without which the
    # status never flags a vertical blank. The same bit asks for an
    # interrupt, which the processor never takes.
    a('st0 #$05')
    a('st1 #$88')
    a('st2 #$00')

    # Once per frame. Bit 5 of the status is set when a vertical blank
    # begins, and reading the status clears it.
    a.label('frame')
    a('lda VIDEO_STATUS')
    a('and #$20')
    a('beq frame')

    # Controller 1. Bit 0 written to the port is SEL, bit 1 is CLR: CLR
    # raised and lowered with SEL high points a multitap, if there is one, at
    # its first controller. With SEL high the port answers Left Down Right Up
    # in bits 3 to 0, with SEL low Run Select II I; a held button reads 0.
    a('lda #$01')
    a('sta PAD')
    a('lda #$03')
    a('sta PAD')
    a('lda #$01')
    a('sta PAD')
    a('nop')                      # the answer takes a moment to change
    a('nop')
    a('lda PAD')
    for _ in range(4):
        a('asl')
    a('sta DIRECTIONS')
    a('stz PAD')
    a('nop')
    a('nop')
    a('lda PAD')
    a('and #$0F')
    a('ora DIRECTIONS')
    a('eor #$FF')                 # a held button is now 1
    a('sta BUTTONS')
    a('inc FRAMES')

    # Colour 1: the frame counter, with a bit flipped for each button held.
    # Colour 2: white, with a bit taken away for each button held.
    a('lda #$01')
    a('sta COLOUR_INDEX')
    a('stz COLOUR_INDEX_HIGH')
    a('lda FRAMES')
    a('eor BUTTONS')
    a('sta COLOUR_VALUE')
    a('stz COLOUR_VALUE_HIGH')
    a('lda BUTTONS')
    a('eor #$FF')
    a('sta COLOUR_VALUE')
    a('lda #$01')
    a('sta COLOUR_VALUE_HIGH')

    # The pitch follows the same value as colour 1: a period of 256 to 511,
    # 3.58 MHz / (32 x period), from 437 Hz down to 219 Hz. A new period
    # leaves the wave where it is, so the tone goes on unbroken.
    a('lda FRAMES')
    a('eor BUTTONS')
    a('sta SOUND_PERIOD')
    a('bra frame')

    # Every interrupt, should one ever be taken.
    a.label('ignore')
    a('rti')

    a.label('square_wave')
    a.data(SQUARE_WAVE)

    return a.link(), a.labels


def card():
    code, labels = program()
    image = bytearray([0xFF]) * SIZE
    assert len(code) <= 0xFFF6 - ORIGIN
    image[:len(code)] = code
    # The vectors at the top of the bank: the second interrupt line (and
    # BRK), the video chip's line, the timer, NMI, and where to start.
    vectors = (
        (0xFFF6, 'ignore'), (0xFFF8, 'ignore'), (0xFFFA, 'ignore'), (0xFFFC, 'ignore'), (0xFFFE, 'reset'),
    )
    for address, name in vectors:
        image[address - ORIGIN:address - ORIGIN + 2] = labels[name].to_bytes(2, 'little')
    return bytes(image)


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    with open(sys.argv[1], 'wb') as handle:
        handle.write(card())


if __name__ == '__main__':
    main()
