use strict;
use warnings;
use Fcntl qw(:DEFAULT :mode);
use Digest::SHA;

# Print a file's size, then a SHA-256 for each offset:length range. Read only.
my ($path, @ranges) = @ARGV;
sysopen(my $in, $path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or die "$!\n";
my @opened = stat($in);
die "Not a regular file.\n" unless @opened && S_ISREG($opened[2]);
# Darwin F_NOCACHE from sys/fcntl.h. Without it, a file this Mac has just written to a share
# is answered from this Mac's memory, which says nothing about what the share stored.
fcntl($in, 48, 1) or die "Could not read past this Mac's cache: $!\n";
print "$opened[7]\n";
for my $range (@ranges) {
    my ($offset, $remaining) = $range =~ /\A(\d+):(\d+)\z/ or die "Invalid sample.\n";
    defined sysseek($in, $offset, 0) or die "$!\n";
    my $sha = Digest::SHA->new(256);
    while ($remaining > 0) {
        my $count = sysread($in, my $chunk, $remaining);
        defined $count or die "$!\n";
        die "The file ended early.\n" unless $count;
        $sha->add($chunk);
        $remaining -= $count;
    }
    print $sha->hexdigest, "\n";
}
