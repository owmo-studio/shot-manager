# Serialize changes to one shot's record. Keep the mutex inode stable across
# record replacements and acquire it only for the short transaction.
use strict;
use warnings;
use Fcntl qw(:DEFAULT :mode O_NOFOLLOW O_EXLOCK O_SHLOCK);
use JSON::PP;
use Cwd qw(realpath);
use Time::HiRes qw(time sleep clock_gettime CLOCK_MONOTONIC);
use Errno qw(ENOENT EACCES EAGAIN EBUSY EWOULDBLOCK);

my ($storage, $root, $identity, $id, $kind, $operation, $token, $lease, $detail, $source, @file_args) = @ARGV;
die "Invalid processing job" unless $id =~ /^[a-f0-9]{64}$/ && $token =~ /^[a-f0-9-]{36}$/;
chdir($root) && realpath('.') eq $root or die "Library moved";
my @root = stat('.');
die "Library replaced" unless "$root[0]:$root[1]" eq $identity;
die "Invalid processing kind" unless $kind eq 'proxy' || $kind eq 'transcript' || $kind eq 'analysis';
my %prefixes = (proxy => 'processing', transcript => 'transcribing', analysis => 'analyzing');
my $prefix = "$id.$prefixes{$kind}";
my $output = $kind eq 'proxy' ? "$id.proxy.mov" : "$id.transcript.json";
my $path = "$prefix.json";
sub read_record {
    my ($name, $limit) = @_;
    $limit //= 65536;
    my $in;
    unless (sysopen($in, $name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)) {
        return undef if $! == ENOENT;
        die "Read processing record: $!";
    }
    die "Invalid processing record" unless -f $in;
    # Darwin F_NOCACHE from sys/fcntl.h. A second SMB client can otherwise
    # read up to the old EOF after the writer has atomically replaced the file.
    if ($storage eq 'smb') { fcntl($in, 48, 1) or die "Read uncached processing record: $!"; }
    my $bytes = '';
    while (length($bytes) <= $limit) {
        my $count = sysread($in, $bytes, $limit + 1 - length($bytes), length($bytes));
        die "Read processing record: $!" unless defined $count;
        last unless $count;
    }
    die "Invalid processing record" unless length($bytes) && length($bytes) <= $limit;
    return $bytes;
}
if ($operation eq 'read') {
    print read_record($path) // '';
    exit;
}
sub processing_lock {
    my ($name) = @_;
    my $mutex;
    my $deadline = clock_gettime(CLOCK_MONOTONIC) + 3;
    while (!sysopen($mutex, $name, O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_EXLOCK, 0600)) {
        my $reason = "$!";
        die "Cannot open this shot's processing lock for exclusive access: $reason\n"
            unless $! == EACCES || $! == EAGAIN || $! == EBUSY || $! == EWOULDBLOCK;
        if (clock_gettime(CLOCK_MONOTONIC) >= $deadline) {
            # Still contended. Nothing has changed, so a caller may repeat a token-checked operation.
            print STDERR "Cannot open this shot's processing lock for exclusive access: $reason\n";
            exit 77;
        }
        sleep(0.04 + rand(0.06));
    }
    die "Invalid processing lock" unless -f $mutex && (stat($mutex))[3] == 1;
    return $mutex;
}

# A fresh open on SMB can return the correct bytes even while lstat still
# reports the empty staging file created before the write. Never trust a
# length mismatch without verifying the exact payload that the Worker sent.
sub checkpoint_bytes_match {
    my ($part, $identity, $size, $digest) = @_;
    return 0 unless defined($digest) && $digest =~ /\A[a-f0-9]{64}\z/ && $size > 0 && $size <= 128 * 1024 * 1024;
    sysopen(my $in, $part, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or die "Open staged checkpoint: $!";
    my @fd = stat($in);
    return 0 unless @fd && S_ISREG($fd[2]) && $fd[3] == 1 && "$fd[0]:$fd[1]" eq $identity;
    fcntl($in, 48, 1) or die "Read uncached checkpoint: $!";
    require Digest::SHA;
    my $sha = Digest::SHA->new(256);
    my $total = 0;
    while ($total <= $size) {
        my $read = sysread($in, my $chunk, 65536);
        defined $read or die "Read staged checkpoint: $!";
        last unless $read;
        $total += $read;
        $sha->add($chunk);
    }
    return $total == $size && $sha->hexdigest eq $digest;
}

sub reviewed_identity {
    my ($name) = @_;
    my @st = Time::HiRes::lstat($name);
    return undef if !@st && $! == ENOENT;
    die "Invalid Library file: $name" unless @st && S_ISREG($st[2]) && $st[3] == 1;
    return join(':', @st[0,1,7], sprintf("%.9f", $st[9]), ($storage eq 'smb' ? () : sprintf("%.9f", $st[10])));
}

# Transfers share a read-only lock on the Library original. Reprocess holds the
# exclusive counterpart while checking the reviewed files and clearing results.
if ($operation eq 'use-metadata') {
    my $mutex = processing_lock(".$id.analyzing.lock");
    $| = 1;
    print "ready\n";
    my $unused;
    sysread(STDIN, $unused, 1);
    exit;
}
if ($operation eq 'use-source' || $operation eq 'review-reset' || $operation eq 'reset') {
    die "Invalid Library source" unless $source =~ /^\Q$id\E\.source\.[a-z0-9]+$/;
    my $mode = $operation eq 'use-source' ? O_SHLOCK : O_EXLOCK;
    my $deadline = clock_gettime(CLOCK_MONOTONIC) + 3;
    my $original;
    while (!sysopen($original, $source, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | $mode)) {
        my $contended = $! == EAGAIN || $! == EBUSY || $! == EWOULDBLOCK;
        die "Cannot open Library source: $!\n" unless $contended || $! == EACCES;
        if (clock_gettime(CLOCK_MONOTONIC) >= $deadline) {
            die "Access to the Library source was denied. Check the file permissions.\n" unless $contended;
            print STDERR "Library source is busy. Close any other preview of this shot or wait for an active transfer to finish, then review again.\n";
            exit 75;
        }
        sleep(0.05);
    }
    my @held = stat($original);
    my @named = lstat($source);
    die "Invalid Library original" unless @held && S_ISREG($held[2]) && @named
        && "$held[0]:$held[1]" eq "$named[0]:$named[1]";
    die "Invalid Library original" if $operation ne 'use-source' && $held[3] != 1;
    if ($operation eq 'use-source') {
        $| = 1;
        print "ready\n";
        # Closing stdin (also on parent exit) releases the lock.
        my $unused;
        sysread(STDIN, $unused, 1);
        exit;
    }
    my @locks;
    if ($operation eq 'reset') {
        @locks = map { processing_lock(".$id.$_.lock") } qw(processing transcribing analyzing);
    }
    my @results = map { "$id.$_" } qw(proxy.mov transcript.json processing.json transcribing.json analyzing.json insights.json);
    my @snapshot = map { reviewed_identity($_) } ($source, "$id.metadata.json", @results);
    die "Library shot changed. Review again." unless defined $snapshot[0] && defined $snapshot[1]
        && index($snapshot[0], "$held[0]:$held[1]:") == 0;
    for my $name (@results[2,3,4]) {
        my $data = read_record($name);
        next unless defined $data;
        my $r = decode_json($data);
        die "Invalid processing record" unless $r->{version} == 1 && ref($r->{requests}) eq 'HASH';
        my $now = time * 1000;
        die "Shot is in use. Wait for processing or Export to finish.\n"
            if ($r->{claim} && $r->{claim}{until} > $now) || grep { $_ > $now } values %{$r->{requests}};
    }
    my $snapshot = encode_json(\@snapshot);
    if ($operation eq 'review-reset') { print $snapshot; exit; }
    die "Library files changed. Review Rebuild Shot Outputs again.\n" unless $snapshot eq $detail;
    my %rebuild = map { $_ => 1 } @file_args;
    die "Choose Proxy or Analysis to rebuild" unless keys(%rebuild) && !grep { $_ ne 'proxy' && $_ ne 'analysis' } keys %rebuild;
    my @clear;
    push @clear, (4, 5, 1, 3) if $rebuild{analysis}; # Analysis record, insights, transcript, legacy transcript record.
    push @clear, (0, 2) if $rebuild{proxy};          # Proxy and encoding record.
    for my $i (@clear) {
        my $expected = $snapshot[$i + 2];
        next unless defined $expected;
        die "Library file changed. Review again." unless (reviewed_identity($results[$i]) // '') eq $expected;
        unlink($results[$i]) or die "Could not clear $results[$i]: $!";
    }
    my $queued = { version => 1, requests => {}, queuedAt => int(time * 1000) };
    if ($rebuild{proxy}) { write_record($queued, "$id.processing.json"); }
    elsif (defined $snapshot[2]) { write_record($queued, "$id.analyzing.json"); }
    print "1";
    exit;
}
my $mutex = processing_lock(".$prefix.lock");
my $record = { version => 1, requests => {} };
my $bytes = read_record($path);
if (defined $bytes) {
    $record = decode_json($bytes);
    die "Invalid processing record" unless $record->{version} == 1 && ref($record->{requests}) eq 'HASH';
}

my $now = time * 1000;
my $claim = $record->{claim};
my $live = $claim && $claim->{until} > $now;
my $owns = $live && $claim->{token} eq $token;
my $changed = 1;
my $ok = 1;
for my $request (keys %{$record->{requests}}) {
    delete $record->{requests}{$request} if $record->{requests}{$request} <= $now;
}
if ($operation eq 'request') { $record->{requests}{$token} = $now + $lease; }
elsif ($operation eq 'withdraw') { $changed = exists $record->{requests}{$token}; delete $record->{requests}{$token}; }
elsif ($operation eq 'queue') {
    # The scan can predate another Worker's publication or queue entry.
    my @result = lstat($output);
    die "Inspect Library result: $!" unless @result || $! == ENOENT;
    if ($kind eq 'analysis' && $record->{completed} && !$record->{recipe}) {
        delete $record->{completed}; delete $record->{hasInsights};
    }
    elsif ($kind eq 'analysis' ? $record->{completed} : @result) { $ok = $changed = 0; }
    elsif ($live || $record->{error} || (defined $bytes && !$claim)) { $changed = 0; }
    else { delete $record->{error}; delete $record->{claim}; }
}
elsif ($operation eq 'claim') {
    my $unavailable = $kind eq 'analysis'
        ? (!defined $source || $source !~ /^\Q$id\E\.source\.[a-z0-9]+$/ || !-f $source || -l $source || $record->{completed} || !-s "$id.proxy.mov" || !-f "$id.proxy.mov" || -l "$id.proxy.mov")
        : lstat($output);
    if ($live || $record->{error} || $unavailable || !-f "$id.metadata.json" || -l "$id.metadata.json") { $ok = $changed = 0; }
    else { $record->{claim} = { token => $token, until => $now + $lease }; delete $record->{error};
        if ($kind eq 'analysis') {
            $record->{claim}{proxy} = reviewed_identity("$id.proxy.mov");
            $record->{claim}{source} = reviewed_identity($source) if defined $source && $source =~ /^\Q$id\E\.source\.[a-z0-9]+$/;
        }
    }
}
elsif ($operation eq 'retry') {
    if ($live || !-f "$id.metadata.json" || -l "$id.metadata.json" ||
        !defined $source || $source !~ /^\Q$id\E\.source\.[a-z0-9]+$/ || !-f $source || -l $source ||
        ($kind eq 'proxy' && defined reviewed_identity($output))) { $ok = $changed = 0; }
    elsif ($record->{error}) { delete @{$record}{qw(error claim)}; $record->{queuedAt} = int($now); }
    elsif ($kind eq 'analysis' && $record->{completed} && grep { !defined reviewed_identity($_) } ("$id.insights.json", "$id.transcript.json")) {
        # Recheck under the claim lock so a stale Retry cannot invalidate a peer's successful repair.
        delete @{$record}{qw(completed hasInsights claim recipe inputIdentity)};
        $record->{queuedAt} = int($now);
    } else { $ok = $changed = 0; }
}
elsif (!$owns) { $ok = $changed = 0; }
elsif ($operation eq 'renew') {
    $claim->{until} = $now + $lease;
    $claim->{stage} = $source if defined $source && length($source) <= 100;
    $claim->{percent} = 0 + $detail if defined($detail) && $detail =~ /^(?:[0-9]{1,2}|100)$/;
}
elsif ($kind eq 'analysis' && ($operation eq 'checkpoint' || $operation eq 'finish-analysis' || $operation eq 'merge-tags')) {
    die "Library media changed during analysis" unless defined $claim->{source} && ($claim->{source} eq (reviewed_identity($source) // ''))
        && $claim->{proxy} eq (reviewed_identity("$id.proxy.mov") // '') && -f "$id.metadata.json" && !-l "$id.metadata.json";
    if ($operation eq 'checkpoint') {
        die "Invalid checkpoint" unless $detail eq 'insights' || $detail eq 'transcript';
        my $part = "$prefix.$token.$detail.partial";
        my @st = lstat($part);
        my $expected = $file_args[0];
        my ($identity, $size) = $expected =~ /\A(\d+:\d+):(\d+)\z/;
        die "Invalid checkpoint identity" unless defined $size && $size > 0;
        my $owned = sub { @st && S_ISREG($st[2]) && $st[3] == 1 && "$st[0]:$st[1]" eq $identity };
        for my $delay (0.05, 0.10, 0.20) {
            last unless $storage eq 'smb' && (!@st ? $! == ENOENT : $owned->() && $st[7] != $size);
            sleep($delay);
            @st = lstat($part);
        }
        my $matches = $owned->() && $st[7] == $size;
        if (!$matches && $storage eq 'smb' && $owned->()) {
            $matches = checkpoint_bytes_match($part, $identity, $size, $file_args[1]);
            @st = lstat($part); # The name must still refer to the same regular file.
            $matches &&= $owned->();
        }
        my $observed = @st ? "$st[0]:$st[1]:$st[7] (links $st[3], mode $st[2])" : "$!";
        die "Cannot publish $detail checkpoint: expected device:inode:bytes $expected, observed $observed.\n" unless $matches;
        reviewed_identity("$id.$detail.json");
        if ($claim->{until} <= time * 1000) { print "0"; exit; }
        rename($part, "$id.$detail.json") or die "Publish checkpoint: $!";
        print "1"; exit;
    }
    if ($operation eq 'finish-analysis') {
        die "Missing analysis results" unless -f "$id.insights.json" && -f "$id.transcript.json";
        $record->{completed} = JSON::PP::true;
        $record->{recipe} = 'shot-analysis-v1';
        $record->{inputIdentity} = $file_args[0];
        $record->{hasInsights} = JSON::PP::true;
        delete $record->{claim}; delete $record->{error};
        write_record($record);
        print "1"; exit;
    }

    die "Invalid Library original" unless $source =~ /^\Q$id\E\.source\.[a-z0-9]+$/;
    my @src = lstat($source);
    die "Library original changed" unless @src && S_ISREG($src[2]) && "$src[0]:$src[1]:$src[7]" eq $file_args[0];
    my $name = "$id.metadata.json";
    my $before = reviewed_identity($name) // die "Missing Library metadata";
    # Keep decimal frame rates and other numeric metadata at their original
    # precision when re-encoding a document to append tags.
    my $metadata_json = JSON::PP->new->utf8->allow_bignum;
    my $metadata = $metadata_json->decode(read_record($name, 1024 * 1024));
    die "Library metadata changed" unless $metadata->{id} eq $id && $metadata->{fingerprint}{value} eq $id && ref $metadata->{tags} eq 'ARRAY';
    my $tags = decode_json($detail);
    my %present = map { $_ => 1 } @{$metadata->{tags}};
    my @new = grep { !$present{$_}++ } @$tags;
    if (@new) {
        push @{$metadata->{tags}}, @new;
        my $json = $metadata_json->encode($metadata);
        die "Library metadata exceeds the size limit" if length($json) > 1024 * 1024;
        my $temp = "$prefix.$token.partial";
        sysopen(my $out, $temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600) or die "Stage analysis tags: $!";
        my @owned = stat($out);
        eval {
            print {$out} $json or die "Write analysis tags: $!";
            close($out) or die "Close analysis tags: $!";
            die "Library metadata changed during publication" unless (reviewed_identity($name) // '') eq $before;
            my @part = lstat($temp);
            die "Staged analysis tags changed" unless @part && S_ISREG($part[2]) && $part[3] == 1
                && "$part[0]:$part[1]" eq "$owned[0]:$owned[1]" && $part[7] == length($json);
            rename($temp, $name) or die "Publish analysis tags: $!";
            1;
        } or do {
            my $failure = $@;
            my @part = lstat($temp);
            unlink($temp) if @part && S_ISREG($part[2]) && $part[3] == 1 && "$part[0]:$part[1]" eq "$owned[0]:$owned[1]";
            die $failure;
        };
    }

}
elsif ($operation eq 'publish') {
    my ($source_id, $part_id) = @file_args;
    die "Invalid Library source" unless $source =~ /^\Q$id\E\.source\.[a-z0-9]+$/;
    my $part = "$prefix.$token.partial";
    for my $file ([$source, $source_id], [$part, $part_id]) {
        my @st = lstat($file->[0]);
        die "Library media changed" unless @st && S_ISREG($st[2]) && "$st[0]:$st[1]:$st[7]" eq $file->[1];
    }
    die "Library shot changed" unless -f "$id.metadata.json" && !-l "$id.metadata.json" && !lstat($output) && $! == ENOENT;
    rename($part, $output) or die "Publish Library result: $!";
    delete $record->{claim}; delete $record->{error}; $record->{requests} = {};
}
elsif ($operation eq 'release' || $operation eq 'fail') {
    delete $record->{claim};
    $record->{error} = $detail if $operation eq 'fail' && !$claim->{transcriptRemoved};
} else { die "Unknown processing operation"; }

sub publish_record {
    my ($tmp, $destination, $owned, $size) = @_;
    return rename($tmp, $destination) unless $storage eq 'smb';
    my $before = reviewed_identity($destination) // '';
    for my $delay (0.05, 0.10, 0.20, 0) {
        return 1 if rename($tmp, $destination);
        return 0 unless $! == EBUSY;
        # Reconcile under the same shot lock. Only retry the rename of our
        # already-written file, and only while the reviewed destination matches.
        sleep($delay) if $delay;
        my @part = lstat($tmp);
        if (!@part && $! == ENOENT) {
            my @published = lstat($destination);
            return 1 if @published && S_ISREG($published[2]) && $published[3] == 1
                && "$published[0]:$published[1]:$published[7]" eq "$owned:$size";
        }
        last unless $delay && @part && S_ISREG($part[2]) && $part[3] == 1
            && "$part[0]:$part[1]:$part[7]" eq "$owned:$size";
        last unless (reviewed_identity($destination) // '') eq $before;
    }
    $! = EBUSY;
    return 0;
}

sub write_record {
    my ($value, $destination) = @_;
    $destination //= $path;
    my $tmp = "$prefix.$token.$$.tmp";
    my $json = encode_json($value);
    sysopen(my $out, $tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600) or die "Stage processing record: $!";
    my @owned = stat($out);
    my $unconfirmed;
    eval {
        print {$out} $json or die "Write processing record: $!";
        close($out) or die "Close processing record: $!";
        unless (publish_record($tmp, $destination, "$owned[0]:$owned[1]", length($json))) {
            $unconfirmed = $operation eq 'queue' && $storage eq 'smb' && ($! == ENOENT || $! == EBUSY);
            die "Could not publish the $kind queue record on the Library share: $!\n" if $unconfirmed;
            die "Publish processing record: $!";
        }
        1;
    } or do {
        my $failure = $@;
        close($out) if defined fileno($out);
        # A share can report failure after publishing. Only clean up our
        # original staging inode if it still exists at the temporary name.
        my @left = lstat($tmp);
        if (@owned && @left && S_ISREG($left[2]) && $left[3] == 1 && "$left[0]:$left[1]" eq "$owned[0]:$owned[1]") {
            unlink($tmp) or warn "Remove staged processing record $tmp: $!\n";
        }
        if ($unconfirmed) { print STDERR $failure; exit 76; }
        die $failure;
    };
}

if ($changed && !$record->{queuedAt}) {
    $record->{queuedAt} = $operation eq 'queue' && defined($detail) && $detail =~ /^\d{10,13}$/ ? 0 + $detail : int($now);
}
if ($operation eq 'publish' && $ok) {
    # The published result is the durable completion record.
    unlink($path) or die "Remove completed processing record: $!";
} elsif ($changed) {
    write_record($record);
}
print $ok;
